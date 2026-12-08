import { createHash, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { activeVersion, ruleVersions } from '../db/schema.js';
import { compileSnapshot, type RuleSnapshot } from './rule-snapshot.js';
import { profileAsync } from './quote-profile.js';
import { ServiceError } from './service-error.js';

type RuleVersion = typeof ruleVersions.$inferSelect;

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item !== null && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : item);
}

export class RuleService {
  private readonly snapshots = new Map<string, Promise<RuleSnapshot>>();

  constructor(private readonly db: Database) {}

  async recoverActive(): Promise<void> {
    const pointer = await this.readPointer();
    if (pointer.versionId) await this.loadSnapshot(pointer.versionId);
  }

  private async readPointer() {
    const [pointer] = await this.db.select().from(activeVersion).where(eq(activeVersion.singleton, true));
    if (!pointer) throw new Error('Active version singleton is missing');
    return pointer;
  }

  private remember(id: string, snapshot: Promise<RuleSnapshot>) {
    this.snapshots.set(id, snapshot);
    if (this.snapshots.size > 8) this.snapshots.delete(this.snapshots.keys().next().value!);
  }

  private loadSnapshot(id: string): Promise<RuleSnapshot> {
    const cached = this.snapshots.get(id);
    if (cached) return cached;
    const loading = this.get(id).then(({ rules }) => compileSnapshot(id, rules)).catch((error: unknown) => {
      if (this.snapshots.get(id) === loading) this.snapshots.delete(id);
      throw error;
    });
    this.remember(id, loading);
    return loading;
  }

  async create(input: unknown): Promise<RuleVersion> {
    const id = randomUUID();
    let snapshot;
    try {
      snapshot = compileSnapshot(id, input);
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError) {
        throw new ServiceError(400, 'invalid_rules', error.message);
      }
      throw error;
    }
    const contentHash = createHash('sha256').update(canonicalJson(snapshot.rules)).digest('hex');
    const [version] = await this.db.insert(ruleVersions)
      .values({ id, rules: snapshot.rules, contentHash }).returning();
    return version;
  }

  async get(id: string, db: Pick<Database, 'select'> = this.db): Promise<RuleVersion> {
    const [version] = await db.select().from(ruleVersions).where(eq(ruleVersions.id, id));
    if (!version) throw new ServiceError(404, 'version_not_found', 'Rule version not found');
    return version;
  }

  async getActive() {
    const { versionId, updatedAt } = await this.readPointer();
    if (!versionId) throw this.noActive();
    return { ...await this.get(versionId), updatedAt };
  }

  async capture(observeLookupMs?: (duration: number) => void): Promise<RuleSnapshot> {
    const started = performance.now();
    const { versionId } = await this.readPointer();
    observeLookupMs?.(performance.now() - started);
    if (!versionId) throw this.noActive();
    return profileAsync('compiled_snapshot', () => this.loadSnapshot(versionId));
  }

  private noActive() {
    return new ServiceError(409, 'no_active_version', 'No rule version has been published');
  }

  async publish(id: string) {
    const historical = await this.get(id);
    const snapshot = compileSnapshot(historical.id, historical.rules);
    const activated = await this.db.transaction(async (tx) => {
      const [pointer] = await tx.select().from(activeVersion)
        .where(eq(activeVersion.singleton, true)).for('update');
      if (!pointer) throw new Error('Active version singleton is missing');
      if (pointer.versionId === id) {
        // Another publisher may have set publishedAt while this one waited.
        return { ...await this.get(id, tx), updatedAt: pointer.updatedAt };
      }
      const [version] = await tx.update(ruleVersions)
        .set({ publishedAt: sql`coalesce(${ruleVersions.publishedAt}, clock_timestamp())` })
        .where(eq(ruleVersions.id, id)).returning();
      const [updated] = await tx.update(activeVersion)
        .set({ versionId: id, updatedAt: sql`clock_timestamp()` })
        .where(eq(activeVersion.singleton, true)).returning();
      return { ...version, updatedAt: updated.updatedAt };
    });
    this.remember(id, Promise.resolve(snapshot));
    return activated;
  }
}

import { createHash, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { activeVersion, ruleVersions } from '../db/schema.js';
import { compileSnapshot, type RuleSnapshot } from './rule-snapshot.js';
import { ServiceError } from './service-error.js';

type RuleVersion = typeof ruleVersions.$inferSelect;

interface Activation {
  readonly version: RuleVersion;
  readonly updatedAt: Date;
  readonly snapshot: RuleSnapshot;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item !== null && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : item);
}

export class RuleService {
  private active?: Activation;
  private publication: Promise<void> = Promise.resolve();

  constructor(private readonly db: Database) {}

  async recoverActive(): Promise<void> {
    const [row] = await this.db.select({ version: ruleVersions, updatedAt: activeVersion.updatedAt })
      .from(activeVersion).innerJoin(ruleVersions, eq(activeVersion.versionId, ruleVersions.id))
      .where(eq(activeVersion.singleton, true));
    this.active = row && { ...row, snapshot: compileSnapshot(row.version.id, row.version.rules) };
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

  getActive() {
    const { version, updatedAt } = this.requireActive();
    return { ...version, updatedAt };
  }

  capture(): RuleSnapshot {
    return this.requireActive().snapshot;
  }

  private requireActive(): Activation {
    if (!this.active) throw new ServiceError(409, 'no_active_version', 'No rule version has been published');
    return this.active;
  }

  publish(id: string) {
    // Serialise the database commit and memory swap together within this process.
    const operation = this.publication.then(async () => {
      const historical = await this.get(id);
      const snapshot = compileSnapshot(historical.id, historical.rules);
      const activation = await this.db.transaction(async (tx) => {
        const [pointer] = await tx.select().from(activeVersion)
          .where(eq(activeVersion.singleton, true)).for('update');
        if (!pointer) throw new Error('Active version singleton is missing');
        if (pointer.versionId === id) {
          return { version: historical, updatedAt: pointer.updatedAt, snapshot };
        }
        const [version] = await tx.update(ruleVersions)
          .set({ publishedAt: sql`coalesce(${ruleVersions.publishedAt}, clock_timestamp())` })
          .where(eq(ruleVersions.id, id)).returning();
        const [updated] = await tx.update(activeVersion)
          .set({ versionId: id, updatedAt: sql`clock_timestamp()` })
          .where(eq(activeVersion.singleton, true)).returning();
        return { version, updatedAt: updated.updatedAt, snapshot };
      });
      this.active = activation;
      return { ...activation.version, updatedAt: activation.updatedAt };
    });
    this.publication = operation.then(() => undefined, () => undefined);
    return operation;
  }
}

import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { createDatabase } from '../src/db/client.js';
import { migrateDatabase } from '../src/db/migrate.js';
import { activeVersion, quotes, ruleVersions } from '../src/db/schema.js';
import { RuleService } from '../src/services/rule-service.js';

const testUrl = process.env.TEST_DATABASE_URL;
const cart = { lines: [{ id: 'line', productId: 'shirt', category: 'clothing', quantity: 2, unitPriceMinor: 1_000 }] };
const fixed = (amountMinor: number) => ({
  id: 'shirt-discount', type: 'fixed', priority: 0, stackable: true,
  selector: { kind: 'product', productId: 'shirt' }, amountMinor,
});
const pricedAt = '2026-03-15T12:00:00.000Z';
const validId = '00000000-0000-4000-8000-000000000001';

describe.skipIf(!testUrl)('pricing API with PostgreSQL', () => {
  const databaseName = 'pricing_test_' + randomUUID().replaceAll('-', '');
  let admin: ReturnType<typeof createDatabase>;
  let database: ReturnType<typeof createDatabase>;
  let app: ReturnType<typeof buildApp>;

  beforeAll(async () => {
    admin = createDatabase(testUrl!);
    await admin.pool.query(`CREATE DATABASE "${databaseName}"`);
    const url = new URL(testUrl!);
    url.pathname = '/' + databaseName;
    database = createDatabase(url.toString());
    await migrateDatabase(database.pool);
  }, 15_000);

  afterAll(async () => {
    if (database) await database.pool.end();
    if (admin) {
      try {
        await admin.pool.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
      } finally {
        await admin.pool.end();
      }
    }
  });

  beforeEach(async () => {
    await database.db.update(activeVersion).set({ versionId: null });
    app = buildApp({}, { db: database.db });
    await app.ready();
  });

  afterEach(async () => app?.close());

  async function createVersion(rules: unknown[]) {
    const response = await app.inject({ method: 'POST', url: '/rules/versions', payload: { rules } });
    expect(response.statusCode, response.body).toBe(201);
    return response.json<{ id: string; contentHash: string; publishedAt: string | null }>();
  }

  async function publish(id: string) {
    const response = await app.inject({ method: 'POST', url: `/rules/versions/${id}/publish` });
    expect(response.statusCode, response.body).toBe(200);
    return response.json<{ id: string; publishedAt: string; updatedAt: string }>();
  }

  async function quote(customerId?: string) {
    const response = await app.inject({ method: 'POST', url: '/quotes', payload: { cart, customerId } });
    expect(response.statusCode, response.body).toBe(201);
    return response.json<Pick<typeof quotes.$inferSelect, 'id' | 'versionId' | 'context' | 'result'>>();
  }

  it('creates immutable versions with a canonical hash and activates complete snapshots', async () => {
    expect((await app.inject('/rules/active')).statusCode).toBe(409);
    const other = { ...fixed(10), id: 'unrelated', selector: { kind: 'product', productId: 'cap' } };
    const first = await createVersion([fixed(100), other]);
    const equivalent = await createVersion([other, { ...fixed(100), selector: { productId: 'shirt', kind: 'product' } }]);
    expect(equivalent.id).not.toBe(first.id);
    expect(equivalent.contentHash).toBe(first.contentHash);
    expect(first.publishedAt).toBeNull();
    const activation = await publish(first.id);
    expect(await publish(first.id)).toEqual(activation);
    expect((await app.inject('/rules/active')).json()).toMatchObject(activation);
    await expect(database.db.update(ruleVersions).set({ rules: [] }).where(eq(ruleVersions.id, first.id)))
      .rejects.toThrow();
    await expect(database.db.delete(ruleVersions).where(eq(ruleVersions.id, first.id))).rejects.toThrow();
    const old = await quote();
    const second = await createVersion([fixed(250)]);
    await publish(second.id);
    const next = await quote();
    expect(old).toMatchObject({ versionId: first.id, result: { finalTotalMinor: 1_800 } });
    expect(next).toMatchObject({ versionId: second.id, result: { finalTotalMinor: 1_500 } });
    expect((await app.inject(`/rules/versions/${first.id}`)).json())
      .toMatchObject({ rules: [fixed(100), other], publishedAt: activation.publishedAt });
    expect((await app.inject(`/quotes/${old.id}`)).json()).toMatchObject(old);
    await expect(database.db.update(quotes).set({ context: { pricedAt } }).where(eq(quotes.id, old.id)))
      .rejects.toThrow();
  });

  it('rejects invalid inputs, unknown IDs and client-supplied eligibility history', async () => {
    const problems = [
      { method: 'POST', url: '/rules/versions', payload: { rules: [fixed(-10)] }, status: 400, code: 'invalid_rules' },
      { method: 'POST', url: '/rules/versions', payload: { rules: [fixed(10), fixed(20)] }, status: 400, code: 'invalid_rules' },
      { method: 'POST', url: '/quotes', payload: { cart }, status: 409, code: 'no_active_version' },
      { method: 'POST', url: '/quotes', payload: { cart: { lines: [{ ...cart.lines[0], quantity: 0 }] } }, status: 400, code: 'invalid_cart' },
      { method: 'POST', url: '/quotes', payload: { cart, customerId: 123 }, status: 400, code: 'invalid_request' },
      { method: 'POST', url: '/quotes', payload: { cart, redemptions: [] }, status: 400, code: 'invalid_request' },
      { method: 'GET', url: '/quotes/no-uuid', status: 400, code: 'invalid_request' },
      { method: 'GET', url: `/rules/versions/${validId}`, status: 404, code: 'version_not_found' },
      { method: 'GET', url: `/quotes/${validId}`, status: 404, code: 'quote_not_found' },
      { method: 'GET', url: `/quotes/${validId}/replay`, status: 404, code: 'quote_not_found' },
    ] as const;
    for (const { status, code, ...request } of problems) {
      const response = await app.inject(request);
      expect(response.statusCode, response.body).toBe(status);
      expect(response.json()).toMatchObject({ error: { code } });
    }
    const version = await createVersion([{ ...fixed(100), eligibility: { oncePer30Days: true } }]);
    await publish(version.id);
    const unknownCustomer = await app.inject({ method: 'POST', url: '/quotes', payload: { cart, customerId: validId } });
    expect(unknownCustomer.statusCode).toBe(404);
    expect(unknownCustomer.json()).toMatchObject({ error: { code: 'customer_not_found' } });
    expect(await quote()).toMatchObject({
      result: { finalTotalMinor: 2_000, rejections: [{ detail: 'customer_required' }] },
    });
  });

  it('serialises concurrent publishes and rolls back a failed pointer update', async () => {
    const first = await createVersion([fixed(100)]);
    const second = await createVersion([fixed(200)]);
    const third = await createVersion([fixed(300)]);
    const service = new RuleService(database.db);
    const published = await Promise.all([service.publish(first.id), service.publish(second.id)]);
    expect(published.map(({ id }) => id)).toEqual([first.id, second.id]);
    const captured = await service.capture();
    expect([first.id, second.id]).toContain(captured.versionId);
    // Explicit sequential publish makes the next rollback assertion unambiguous.
    await service.publish(second.id);
    await app.close();
    app = buildApp({}, { db: database.db });
    await app.ready();
    await database.pool.query(`CREATE FUNCTION fail_activation() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'test activation failure'; END; $$`);
    await database.pool.query('CREATE TRIGGER fail_activation BEFORE UPDATE ON active_version FOR EACH ROW EXECUTE FUNCTION fail_activation()');
    try {
      const response = await app.inject({ method: 'POST', url: `/rules/versions/${third.id}/publish` });
      expect(response.statusCode).toBe(500);
      expect(response.json()).toMatchObject({ error: { code: 'internal_error' } });
      expect((await app.inject('/rules/active')).json()).toMatchObject({ id: second.id });
      expect((await app.inject(`/rules/versions/${third.id}`)).json()).toMatchObject({ publishedAt: null });
      const [pointer] = await database.db.select().from(activeVersion);
      expect(pointer.versionId).toBe(second.id);
    } finally {
      await database.pool.query('DROP TRIGGER fail_activation ON active_version');
      await database.pool.query('DROP FUNCTION fail_activation()');
    }
    expect((await publish(third.id)).id).toBe(third.id);
  });

  it('returns the complete persisted quote while sampling request timings', async () => {
    const version = await createVersion([fixed(175)]);
    await publish(version.id);
    const instrumented = buildApp({}, { db: database.db, profileEvery: 1 });
    try {
      const created = await instrumented.inject({ method: 'POST', url: '/quotes', payload: { cart } });
      expect(created.statusCode, created.body).toBe(201);
      const { id } = created.json<{ id: string }>();
      const saved = await instrumented.inject(`/quotes/${id}`);
      expect(saved.json()).toEqual(created.json());
      expect((await instrumented.inject(`/quotes/${id}/replay`)).json()).toMatchObject({ matches: true });
      expect(created.headers['x-quote-profile']).toEqual(expect.stringContaining('quote_serialization='));
      expect(created.headers['x-quote-profile']).toEqual(expect.stringContaining('response_serialization='));
      expect(saved.headers['x-quote-profile']).toBeUndefined();
    } finally {
      await instrumented.close();
    }
  });

  it('checks the authoritative pointer on both warm replicas and fails closed when it cannot be read', async () => {
    const first = await createVersion([fixed(100)]);
    const second = await createVersion([fixed(250)]);
    await publish(first.id);
    const peer = buildApp({}, { db: database.db });
    try {
      const request = () => peer.inject({ method: 'POST', url: '/quotes', payload: { cart } });
      expect((await request()).json()).toMatchObject({ versionId: first.id });
      await publish(second.id);
      expect((await request()).json()).toMatchObject({ versionId: second.id });
      const before = await database.db.$count(quotes);
      await database.db.execute(sql`alter table active_version rename to unavailable_active_version`);
      try {
        const failed = await request();
        expect(failed.statusCode).toBe(500);
        expect(await database.db.$count(quotes)).toBe(before);
      } finally {
        await database.db.execute(sql`alter table unavailable_active_version rename to active_version`);
      }
      expect((await request()).json()).toMatchObject({ versionId: second.id });
    } finally {
      await peer.close();
    }
  });

  it('captures a single version for quotes already in flight during publication', async () => {
    await app.close();
    let signalEntered!: () => void;
    let releaseQuotes!: () => void;
    const entered = new Promise<void>((resolve) => { signalEntered = resolve; });
    const release = new Promise<void>((resolve) => { releaseQuotes = resolve; });
    let waiting = 0;
    app = buildApp({}, { db: database.db, quoteOptions: { customerContext: async () => {
      if (++waiting === 12) signalEntered();
      await release;
      return undefined;
    } } });
    const first = await createVersion([fixed(100)]);
    const second = await createVersion([fixed(300)]);
    await publish(first.id);
    const pending = Promise.all(Array.from({ length: 12 }, () => quote('test')));
    try {
      await entered;
      await publish(second.id);
    } finally {
      releaseQuotes();
    }
    for (const old of await pending) {
      expect(old).toMatchObject({ versionId: first.id, result: { finalTotalMinor: 1_800 } });
    }
    expect(await quote()).toMatchObject({ versionId: second.id, result: { finalTotalMinor: 1_400 } });
  });

  it('replays 200 historical quotes after multiple publications and a restart', async () => {
    await app.close();
    let timestamp = pricedAt;
    let visits = ['2026-03-14T12:00:00.000Z'];
    app = buildApp({}, { db: database.db, quoteOptions: {
      clock: () => new Date(timestamp),
      customerContext: async (customerId) => ({ customerId, completedVisits: visits, redemptions: [] }),
    } });
    const old = await createVersion([
      { ...fixed(100), eligibility: { nthVisitInMonth: 2, oncePer30Days: true } },
      { id: 'order', type: 'spendThreshold', stackable: true, priority: 1, thresholdMinor: 1_000,
        discount: { type: 'fixed', amountMinor: 101 } },
    ]);
    await publish(old.id);
    const historical = [];
    for (let batch = 0; batch < 10; batch++) {
      historical.push(...await Promise.all(Array.from({ length: 20 }, () => quote('fixture-customer'))));
    }
    expect(historical[0]).toMatchObject({
      context: { pricedAt, customer: { completedVisits: visits } },
      result: { finalTotalMinor: 1_799, totalDiscountMinor: 201 },
    });
    timestamp = '2026-04-01T12:00:00.000Z';
    visits = [];
    await publish((await createVersion([fixed(10)])).id);
    const latest = await createVersion([fixed(230)]);
    await publish(latest.id);
    await app.close();
    await Promise.all([migrateDatabase(database.pool), migrateDatabase(database.pool)]);
    app = buildApp({}, { db: database.db });
    expect((await app.inject('/rules/active')).json()).toMatchObject({ id: latest.id });
    const count = await database.db.$count(quotes);
    for (let index = 0; index < historical.length; index += 20) {
      await Promise.all(historical.slice(index, index + 20).map(async (original) => {
        const replay = await app.inject(`/quotes/${original.id}/replay`);
        expect(replay.statusCode, replay.body).toBe(200);
        expect(replay.json()).toEqual({
          id: original.id, versionId: old.id, algorithmVersion: '1', matches: true, result: original.result,
        });
      }));
    }
    expect(await database.db.$count(quotes)).toBe(count);
  }, 20_000);

  it('reports replay differences and refuses an unsupported historical algorithm', async () => {
    await publish((await createVersion([fixed(100)])).id);
    const original = await quote();
    const [stored] = await database.db.select().from(quotes).where(eq(quotes.id, original.id));
    const unsupported = randomUUID();
    const different = randomUUID();
    await database.db.insert(quotes).values([
      { ...stored, id: unsupported, algorithmVersion: 'future' },
      { ...stored, id: different, result: { ...stored.result, finalTotalMinor: 0 } },
    ]);
    expect((await app.inject(`/quotes/${unsupported}/replay`)).statusCode).toBe(409);
    expect((await app.inject(`/quotes/${different}/replay`)).json()).toMatchObject({
      matches: false, result: { finalTotalMinor: 1_800 },
    });
  });

  it('persists no quote on exhaustion or database insertion failure', async () => {
    await publish((await createVersion([fixed(100)])).id);
    await app.close();
    app = buildApp({}, { db: database.db, quoteOptions: { maxNodes: 1 } });
    const count = await database.db.$count(quotes);
    const limited = await app.inject({ method: 'POST', url: '/quotes', payload: { cart } });
    expect(limited.statusCode).toBe(422);
    expect(limited.json()).toMatchObject({ error: { code: 'pricing_budget_exceeded' } });
    await app.close();
    app = buildApp({}, { db: database.db });
    await database.db.execute(sql`alter table quotes add constraint test_reject_inserts check (false) not valid`);
    try {
      const failure = await app.inject({ method: 'POST', url: '/quotes', payload: { cart } });
      expect(failure.statusCode).toBe(500);
      expect(failure.json()).toMatchObject({ error: { code: 'internal_error' } });
    } finally {
      await database.db.execute(sql`alter table quotes drop constraint test_reject_inserts`);
    }
    expect(await database.db.$count(quotes)).toBe(count);
  });
});

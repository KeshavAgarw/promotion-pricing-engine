import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { createDatabase } from '../src/db/client.js';
import { migrateDatabase } from '../src/db/migrate.js';
import { confirmationKeys, customerVisits, orders, quotes, redemptions } from '../src/db/schema.js';
import { QUOTE_TTL_MS } from '../src/services/purchase-service.js';

const url = process.env.TEST_DATABASE_URL;
const cart = { lines: [{ id: 'line', productId: 'shirt', category: 'clothing', quantity: 1, unitPriceMinor: 1_000 }] };
const base = Date.parse('2026-03-15T12:00:00.000Z');
const day = 24 * 60 * 60 * 1_000;
const rule = (id = 'monthly', eligibility = { oncePer30Days: true } as {
  oncePer30Days?: boolean; nthVisitInMonth?: number;
}, amountMinor = 200) => ({
  id, type: 'fixed', priority: 1, stackable: true, selector: { kind: 'product', productId: 'shirt' },
  amountMinor, eligibility,
});

function percentiles(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (fraction: number) => Number(sorted[Math.ceil(fraction * sorted.length) - 1].toFixed(3));
  return { p50: at(0.5), p95: at(0.95) };
}

describe.skipIf(!url)('authoritative purchase confirmation with PostgreSQL', () => {
  const name = 'purchase_test_' + randomUUID().replaceAll('-', '');
  let admin: ReturnType<typeof createDatabase>;
  let first: ReturnType<typeof createDatabase>;
  let second: ReturnType<typeof createDatabase>;
  let primary: ReturnType<typeof buildApp>;
  let secondary: ReturnType<typeof buildApp>;
  let now = base;
  const lockMs: number[] = [];

  beforeAll(async () => {
    admin = createDatabase(url!);
    await admin.pool.query(`CREATE DATABASE "${name}"`);
    const target = new URL(url!);
    target.pathname = '/' + name;
    first = createDatabase(target.toString());
    second = createDatabase(target.toString());
    await migrateDatabase(first.pool);
    primary = makeApp(first);
    await primary.ready();
  }, 15_000);

  function makeApp(connection: ReturnType<typeof createDatabase>, maxNodes?: number) {
    return buildApp({}, {
      db: connection.db,
      quoteOptions: { clock: () => new Date(now), maxNodes },
      observeCustomerLockMs: (duration) => lockMs.push(duration),
    });
  }

  async function restartSecondary() {
    await secondary?.close();
    secondary = makeApp(second);
    await secondary.ready();
  }

  afterAll(async () => {
    await primary?.close();
    await secondary?.close();
    await first?.pool.end();
    await second?.pool.end();
    if (admin) {
      try {
        await admin.pool.query(`DROP DATABASE IF EXISTS "${name}"`);
      } finally {
        await admin.pool.end();
      }
    }
  });

  async function publish(rules: unknown[]) {
    const created = await primary.inject({ method: 'POST', url: '/rules/versions', payload: { rules } });
    expect(created.statusCode, created.body).toBe(201);
    const { id } = created.json<{ id: string }>();
    const active = await primary.inject({ method: 'POST', url: `/rules/versions/${id}/publish` });
    expect(active.statusCode, active.body).toBe(200);
    return id;
  }

  async function customer() {
    const response = await primary.inject({ method: 'POST', url: '/customers', payload: {} });
    expect(response.statusCode, response.body).toBe(201);
    return response.json<{ id: string }>().id;
  }

  async function quote(customerId?: string, app = primary) {
    const response = await app.inject({ method: 'POST', url: '/quotes', payload: { cart, customerId } });
    expect(response.statusCode, response.body).toBe(201);
    return response.json<typeof quotes.$inferSelect>();
  }

  function redeem(id: string, key: string, branchId?: string, app = primary) {
    return app.inject({
      method: 'POST', url: `/quotes/${id}/redeem`,
      headers: { 'idempotency-key': key }, payload: { branchId },
    });
  }

  async function counts(customerId: string) {
    return {
      orders: await first.db.$count(orders, eq(orders.customerId, customerId)),
      visits: await first.db.$count(customerVisits, eq(customerVisits.customerId, customerId)),
      redemptions: await first.db.$count(redemptions, eq(redemptions.customerId, customerId)),
    };
  }

  it('creates customers and rejects unknown IDs, anonymous confirmation and client eligibility history', async () => {
    now = base;
    await publish([rule()]);
    const id = await customer();
    expect((await primary.inject(`/customers/${id}`)).json()).toMatchObject({ id });
    expect((await primary.inject(`/customers/${randomUUID()}`)).statusCode).toBe(404);
    const unknown = await primary.inject({ method: 'POST', url: '/quotes', payload: { cart, customerId: randomUUID() } });
    expect(unknown.statusCode).toBe(404);
    const bad = await primary.inject({ method: 'POST', url: '/quotes', payload: { cart, customerId: id, completedVisits: [] } });
    expect(bad.statusCode).toBe(400);
    const anonymous = await quote();
    expect(anonymous.result.finalTotalMinor).toBe(1_000);
    expect((await redeem(anonymous.id, 'anonymous')).json()).toMatchObject({ error: { code: 'customer_required' } });
    expect((await primary.inject({ method: 'POST', url: `/quotes/${anonymous.id}/redeem`, payload: {} })).statusCode)
      .toBe(400);
    const eligible = await quote(id);
    expect(eligible.context.customer).toEqual({ customerId: id, completedVisits: [], redemptions: [] });
    expect(eligible.result.finalTotalMinor).toBe(800);
    expect(await counts(id)).toEqual({ orders: 0, visits: 0, redemptions: 0 });
  });

  it('counts completed visits in UTC only and records the Nth-visit application', async () => {
    const id = await customer();
    await publish([rule('nth', { nthVisitInMonth: 2 })]);
    now = Date.parse('2026-02-28T23:59:59.900Z');
    const february = await quote(id);
    expect(february.result.finalTotalMinor).toBe(1_000);
    expect((await redeem(february.id, 'february', 'branch-1')).statusCode).toBe(201);
    now = Date.parse('2026-03-01T00:00:00.000Z');
    const march = await quote(id);
    expect(march.context.customer?.completedVisits).toEqual([]);
    expect(march.result.finalTotalMinor).toBe(1_000);
    expect((await redeem(march.id, 'march-first')).statusCode).toBe(201);
    now += 1;
    const secondVisit = await quote(id);
    expect(secondVisit.context.customer?.completedVisits).toEqual(['2026-03-01T00:00:00.000Z']);
    expect(secondVisit.result.finalTotalMinor).toBe(800);
    expect((await redeem(secondVisit.id, 'march-second')).statusCode).toBe(201);
    expect(await counts(id)).toEqual({ orders: 3, visits: 3, redemptions: 1 });
  });

  it('does not grant the same Nth visit twice when the clock has the same millisecond', async () => {
    now = base;
    await publish([rule('first-visit', { nthVisitInMonth: 1 })]);
    await restartSecondary();
    const id = await customer();
    const [a, b] = await Promise.all([quote(id), quote(id, secondary)]);
    const results = await Promise.all([
      redeem(a.id, 'same-ms-a'), redeem(b.id, 'same-ms-b', undefined, secondary),
    ]);
    expect(results.map(({ statusCode }) => statusCode).sort()).toEqual([201, 409]);
    expect(results.find(({ statusCode }) => statusCode === 409)?.json())
      .toMatchObject({ status: 'reconfirmation_required', quote: {
        context: { pricedAt: new Date(base + 1).toISOString() }, result: { finalTotalMinor: 1_000 },
      } });
    expect(await counts(id)).toEqual({ orders: 1, visits: 1, redemptions: 1 });
  });

  it('preserves cooldown across published versions and honors the exact thirty-day boundary', async () => {
    now = base;
    const id = await customer();
    const original = await publish([rule()]);
    const abandoned = await quote(id);
    const accepted = await quote(id);
    expect(abandoned.result.finalTotalMinor).toBe(800);
    const confirmation = await redeem(accepted.id, 'initial', 'store-7');
    expect(confirmation.statusCode, confirmation.body).toBe(201);
    const { order } = confirmation.json<{ order: typeof orders.$inferSelect }>();
    expect((await primary.inject(`/orders/${order.id}`)).json()).toMatchObject({ branchId: 'store-7', versionId: original });
    await publish([rule('monthly', { oncePer30Days: true }, 250)]);
    now = base + 30 * day - 1;
    const blocked = await quote(id);
    expect(blocked.result.finalTotalMinor).toBe(1_000);
    expect(blocked.context.customer?.redemptions).toEqual([{ ruleId: 'monthly', redeemedAt: new Date(base).toISOString() }]);
    now += 1;
    const eligible = await quote(id);
    expect(eligible.result.finalTotalMinor).toBe(750);
    expect(eligible.context.customer?.redemptions).toEqual(blocked.context.customer?.redemptions);
    const replay = await primary.inject(`/quotes/${abandoned.id}/replay`);
    expect(replay.json()).toMatchObject({ matches: true, result: abandoned.result });
    expect(await counts(id)).toEqual({ orders: 1, visits: 1, redemptions: 1 });
    expect((await redeem(eligible.id, 'boundary')).statusCode).toBe(201);
  });

  it('persists a replacement quote for explicit reconfirmation without writing a purchase', async () => {
    now = base;
    const id = await customer();
    const versionId = await publish([rule('one'), rule('two', { oncePer30Days: true }, 100)]);
    const winner = await quote(id);
    const stale = await quote(id);
    const winnerResult = await redeem(winner.id, 'first');
    expect(winnerResult.statusCode).toBe(201);
    expect(await counts(id)).toEqual({ orders: 1, visits: 1, redemptions: 2 });
    await publish([rule('different')]);
    const conflict = await redeem(stale.id, 'stale', 'north');
    expect(conflict.statusCode, conflict.body).toBe(409);
    const replacement = conflict.json<{ quote: typeof quotes.$inferSelect }>().quote;
    expect(replacement).toMatchObject({ versionId, result: { finalTotalMinor: 1_000 } });
    expect((await primary.inject(`/quotes/${replacement.id}`)).statusCode).toBe(200);
    expect((await redeem(stale.id, 'stale', 'north')).json()).toEqual(conflict.json());
    expect(await counts(id)).toEqual({ orders: 1, visits: 1, redemptions: 2 });
    expect((await redeem(replacement.id, 'reconfirmed', 'north')).statusCode).toBe(201);
    expect(await counts(id)).toEqual({ orders: 2, visits: 2, redemptions: 2 });
  });

  it('honors original rules until expiration and returns a committed response after restart', async () => {
    now = base;
    const id = await customer();
    const versionId = await publish([rule()]);
    const original = await quote(id);
    const expiring = await quote(id);
    await publish([]);
    const committed = await redeem(original.id, 'lost-response', 'branch');
    expect(committed.statusCode).toBe(201);
    expect(committed.json()).toMatchObject({ order: { versionId, result: { finalTotalMinor: 800 } } });
    now += QUOTE_TTL_MS;
    await restartSecondary();
    expect((await redeem(original.id, 'lost-response', 'branch', secondary)).json()).toEqual(committed.json());
    expect((await redeem(original.id, 'lost-response', 'elsewhere', secondary)).json())
      .toMatchObject({ error: { code: 'idempotency_conflict' } });
    expect((await redeem(expiring.id, 'lost-response', 'branch', secondary)).json())
      .toMatchObject({ error: { code: 'idempotency_conflict' } });
    expect((await redeem(original.id, 'different-key', 'branch', secondary)).json())
      .toMatchObject({ error: { code: 'quote_already_confirmed' } });
    expect((await redeem(expiring.id, 'expired', undefined, secondary)).json())
      .toMatchObject({ error: { code: 'quote_expired' } });
    expect(await counts(id)).toEqual({ orders: 1, visits: 1, redemptions: 1 });
  });

  it('deduplicates concurrent requests with the same key and allows independent customers', async () => {
    now = base;
    await publish([rule()]);
    await restartSecondary();
    const [id, other] = await Promise.all([customer(), customer()]);
    const [a, b] = await Promise.all([quote(id), quote(other, secondary)]);
    const results = await Promise.all([
      redeem(a.id, 'duplicate', 'north'), redeem(a.id, 'duplicate', 'north', secondary),
      redeem(b.id, 'independent', 'south', secondary),
    ]);
    expect(results.map((response) => response.statusCode)).toEqual([201, 201, 201]);
    expect(results[0].json()).toEqual(results[1].json());
    expect(await counts(id)).toEqual({ orders: 1, visits: 1, redemptions: 1 });
    expect(await counts(other)).toEqual({ orders: 1, visits: 1, redemptions: 1 });
  });

  it('rolls back a failure after writing the order, redemption and visit, and retries cleanly', async () => {
    now = base;
    await publish([rule()]);
    const id = await customer();
    const original = await quote(id);
    await first.db.execute(sql`alter table confirmation_keys add constraint reject_test_key
      check (key <> 'rollback-test') not valid`);
    try {
      const failure = await redeem(original.id, 'rollback-test');
      expect(failure.statusCode).toBe(500);
      expect(await counts(id)).toEqual({ orders: 0, visits: 0, redemptions: 0 });
      expect(await first.db.$count(confirmationKeys, eq(confirmationKeys.key, 'rollback-test'))).toBe(0);
    } finally {
      await first.db.execute(sql`alter table confirmation_keys drop constraint reject_test_key`);
    }
    expect((await redeem(original.id, 'rollback-test')).statusCode).toBe(201);
    expect(await counts(id)).toEqual({ orders: 1, visits: 1, redemptions: 1 });
  });

  it('does not record a purchase when confirmation runs out of optimisation budget', async () => {
    now = base;
    await publish([rule()]);
    const id = await customer();
    const original = await quote(id);
    const limited = makeApp(second, 1);
    try {
      const response = await redeem(original.id, 'budget-test', undefined, limited);
      expect(response.statusCode).toBe(422);
      expect(await counts(id)).toEqual({ orders: 0, visits: 0, redemptions: 0 });
      expect(await first.db.$count(confirmationKeys, eq(confirmationKeys.key, 'budget-test'))).toBe(0);
    } finally {
      await limited.close();
    }
  });

  it('serialises 200 same-customer attempts across separate pools in three rounds', async () => {
    now = base;
    await publish([rule()]);
    await restartSecondary();
    const apps = [primary, secondary];

    for (let round = 1; round <= 3; round++) {
      const id = await customer();
      const originals = await Promise.all(Array.from({ length: 200 }, (_, index) => quote(id, apps[index % 2])));
      expect(originals.every(({ result }) => result.finalTotalMinor === 800)).toBe(true);
      expect(await counts(id)).toEqual({ orders: 0, visits: 0, redemptions: 0 });
      lockMs.length = 0;
      let peakPoolQueue = 0;
      const observer = setInterval(() => {
        peakPoolQueue = Math.max(peakPoolQueue, first.pool.waitingCount + second.pool.waitingCount);
      }, 1);
      const durations: number[] = [];
      let attempts;
      try {
        attempts = await Promise.all(originals.map(async ({ id: quoteId }, index) => {
          const started = performance.now();
          const key = `round-${round}-${index}`;
          const response = await redeem(quoteId, key, 'branch', apps[index % 2]);
          durations.push(performance.now() - started);
          return { response, key, quoteId };
        }));
      } finally {
        clearInterval(observer);
      }
      const winners = attempts.filter(({ response }) => response.statusCode === 201);
      const losing = attempts.filter(({ response }) => response.statusCode === 409);
      expect(winners).toHaveLength(1);
      expect(losing).toHaveLength(199);
      expect(losing.every(({ response }) => {
        const result = response.json<{ status: string; quote: typeof quotes.$inferSelect }>();
        return result.status === 'reconfirmation_required' && result.quote.result.finalTotalMinor === 1_000;
      })).toBe(true);
      const replacements = new Set(losing.map(({ response }) => response.json<{ quote: typeof quotes.$inferSelect }>().quote.id));
      expect(replacements.size).toBe(199);
      expect(await first.db.$count(quotes, inArray(quotes.id, [...replacements]))).toBe(199);
      expect(await counts(id)).toEqual({ orders: 1, visits: 1, redemptions: 1 });
      const [winning] = winners;
      const { order } = winning.response.json<{ order: typeof orders.$inferSelect }>();
      expect(order.result.finalTotalMinor).toBe(800);
      expect(await first.db.$count(redemptions, and(eq(redemptions.ruleId, 'monthly'),
        eq(redemptions.orderId, order.id), eq(redemptions.quoteId, winning.quoteId)))).toBe(1);
      expect(await first.db.$count(customerVisits, eq(customerVisits.orderId, order.id))).toBe(1);
      expect(await first.db.$count(confirmationKeys, eq(confirmationKeys.orderId, order.id))).toBe(1);
      expect((await redeem(winning.quoteId, winning.key, 'branch', secondary)).json()).toEqual(winning.response.json());
      expect(await counts(id)).toEqual({ orders: 1, visits: 1, redemptions: 1 });
      expect(lockMs).toHaveLength(200);
      console.info(JSON.stringify({
        round, confirmed: winners.length, reconfirmationRequired: losing.length, unexpectedResponses: 0,
        confirmationMs: percentiles(durations), customerLockQueryMs: percentiles(lockMs), peakPoolQueue,
      }));
    }
  }, 60_000);

  it('measures serial quotes and confirmations with authoritative visit and redemption reads', async () => {
    now = base;
    await publish([rule()]);
    const id = await customer();
    const quoteMs: number[] = [];
    const confirmMs: number[] = [];
    for (let index = -5; index < 60; index++) {
      now += 10;
      let started = performance.now();
      const original = await quote(id);
      const quoteDuration = performance.now() - started;
      started = performance.now();
      const response = await redeem(original.id, `serial-${index}`);
      const confirmDuration = performance.now() - started;
      expect(response.statusCode, response.body).toBe(201);
      if (index >= 0) {
        quoteMs.push(quoteDuration);
        confirmMs.push(confirmDuration);
      }
    }
    expect(await counts(id)).toEqual({ orders: 65, visits: 65, redemptions: 1 });
    console.info(JSON.stringify({ measured: 60, warmups: 5, transport: 'Fastify injection',
      quoteMs: percentiles(quoteMs), confirmationMs: percentiles(confirmMs) }));
  }, 30_000);
});

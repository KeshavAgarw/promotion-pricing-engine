import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { createDatabase } from '../src/db/client.js';
import { migrateDatabase } from '../src/db/migrate.js';
import { activeVersion, confirmationKeys, customerVisits, orders, quotes, redemptions, ruleVersions } from '../src/db/schema.js';
import type { PromotionRule } from '../src/types/promotion.js';

const url = process.env.TEST_DATABASE_URL;
const fixed = (id: string, amountMinor: number, eligibility?: PromotionRule['eligibility']): PromotionRule => ({
  id, type: 'fixed', priority: 1, stackable: true, selector: { kind: 'product', productId: 'shirt' },
  amountMinor, ...(eligibility && { eligibility }),
});

const cart = (unitPriceMinor: number) => ({
  lines: [{ id: 'line', productId: 'shirt', category: 'clothing', quantity: 1, unitPriceMinor }],
});

describe.skipIf(!url)('historical rule simulation with PostgreSQL', () => {
  const name = 'simulation_test_' + randomUUID().replaceAll('-', '');
  let admin: ReturnType<typeof createDatabase>;
  let db: ReturnType<typeof createDatabase>;
  let app: ReturnType<typeof buildApp>;
  let now: string;

  beforeAll(async () => {
    admin = createDatabase(url!);
    await admin.pool.query(`CREATE DATABASE "${name}"`);
    const target = new URL(url!);
    target.pathname = '/' + name;
    db = createDatabase(target.toString());
    await migrateDatabase(db.pool);
    app = buildApp({}, { db: db.db, quoteOptions: { clock: () => new Date(now) } });
    await app.ready();
  }, 15_000);

  afterAll(async () => {
    await app?.close();
    await db?.pool.end();
    if (admin) {
      try {
        await admin.pool.query(`DROP DATABASE IF EXISTS "${name}"`);
      } finally {
        await admin.pool.end();
      }
    }
  });

  async function version(rules: readonly PromotionRule[], publish = false) {
    const result = await app.inject({ method: 'POST', url: '/rules/versions', payload: { rules } });
    expect(result.statusCode, result.body).toBe(201);
    const { id } = result.json<{ id: string }>();
    if (publish) {
      expect((await app.inject({ method: 'POST', url: `/rules/versions/${id}/publish` })).statusCode).toBe(200);
    }
    return id;
  }

  async function customer() {
    const response = await app.inject({ method: 'POST', url: '/customers', payload: {} });
    expect(response.statusCode, response.body).toBe(201);
    return response.json<{ id: string }>().id;
  }

  async function quote(customerId: string, price: number) {
    const response = await app.inject({ method: 'POST', url: '/quotes', payload: { cart: cart(price), customerId } });
    expect(response.statusCode, response.body).toBe(201);
    return response.json<{ id: string }>().id;
  }

  async function confirm(quoteId: string) {
    const response = await app.inject({
      method: 'POST', url: `/quotes/${quoteId}/redeem`,
      headers: { 'idempotency-key': randomUUID() }, payload: {},
    });
    expect(response.statusCode, response.body).toBe(201);
    return response.json<{ order: { id: string; confirmedAt: string } }>().order;
  }

  function simulate(id: string, from: string, to: string, maxOrders = 40, target = app) {
    return target.inject({ method: 'POST', url: `/rules/versions/${id}/simulate`, payload: { from, to, maxOrders } });
  }

  async function snapshot() {
    return Promise.all([
      db.db.select().from(activeVersion), db.db.select().from(ruleVersions).orderBy(ruleVersions.id),
      db.db.select().from(quotes).orderBy(quotes.id), db.db.select().from(orders).orderBy(orders.id),
      db.db.select().from(customerVisits).orderBy(customerVisits.id),
      db.db.select().from(redemptions).orderBy(redemptions.id),
      db.db.select().from(confirmationKeys).orderBy(confirmationKeys.key),
    ]);
  }

  it('compares lower, higher and unchanged orders from multiple versions without writing anything', async () => {
    const owner = await customer();
    const before = await version([], true);
    now = '2026-01-01T00:00:00.000Z';
    const a = await confirm(await quote(owner, 1_000));
    const after = await version([fixed('old', 200)], true);
    now = '2026-01-02T00:00:00.000Z';
    const b = await confirm(await quote(owner, 1_000));
    now = '2026-01-03T00:00:00.000Z';
    const c = await confirm(await quote(owner, 0));
    const draft = await version([fixed('new', 100)]);
    const state = await snapshot();
    const response = await simulate(draft, a.confirmedAt, '2026-01-04T00:00:00Z');
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      versionId: draft, examined: 3, simulated: 3, skipped: 0, hasMore: false,
      originalRevenueMinor: '1800', simulatedRevenueMinor: '1800', revenueDifferenceMinor: '0',
      originalTotalDiscountMinor: '200', simulatedTotalDiscountMinor: '200', revenueDifferencePercent: '0.00',
      changed: { increased: 1, decreased: 1, unchanged: 1 },
      details: [
        { orderId: a.id, originalVersionId: before, pricedAt: a.confirmedAt, revenueDifferenceMinor: -100 },
        { orderId: b.id, originalVersionId: after, pricedAt: b.confirmedAt, revenueDifferenceMinor: 100 },
        { orderId: c.id, originalVersionId: after, pricedAt: c.confirmedAt, revenueDifferenceMinor: 0 },
      ],
    });
    expect((await simulate(draft, a.confirmedAt, b.confirmedAt, 1)).json()).toMatchObject({
      examined: 1, hasMore: false, revenueDifferencePercent: '-10.00',
    });
    expect((await simulate(draft, a.confirmedAt, c.confirmedAt, 1)).json()).toMatchObject({
      examined: 1, hasMore: true,
    });
    expect((await simulate(draft, c.confirmedAt, '2026-01-04T00:00:00Z')).json()).toMatchObject({
      examined: 1, simulated: 1, revenueDifferencePercent: null,
    });
    expect(await snapshot()).toEqual(state);
  });

  it('uses the final confirmation visit history, UTC month, and actual earlier redemptions', async () => {
    const owner = await customer();
    const cooldown = fixed('cooldown', 200, { oncePer30Days: true });
    await version([], true);
    now = '2026-02-01T00:00:00.000Z';
    const earlierQuote = await quote(owner, 1_000);
    await version([cooldown], true);
    const first = await confirm(await quote(owner, 1_000));
    // Same wall clock under the customer lock. The earlier quote did not see the new visit.
    const second = await confirm(earlierQuote);
    expect(second.confirmedAt).toBe('2026-02-01T00:00:00.001Z');

    now = '2026-02-28T23:59:59.999Z';
    const boundaryQuote = await quote(owner, 1_000);
    now = '2026-03-01T00:00:00.000Z';
    const march = await confirm(boundaryQuote);
    const draft = await version([cooldown, fixed('second-visit', 100, { nthVisitInMonth: 2 })]);
    const state = await snapshot();
    const response = await simulate(draft, first.confirmedAt, '2026-03-02T00:00:00Z');
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      originalRevenueMinor: '2800', simulatedRevenueMinor: '2700', revenueDifferencePercent: '-3.57',
      details: [
        { orderId: first.id, pricedAt: first.confirmedAt, originalTotalMinor: 800, simulatedTotalMinor: 800 },
        { orderId: second.id, pricedAt: second.confirmedAt, originalTotalMinor: 1_000, simulatedTotalMinor: 900 },
        { orderId: march.id, pricedAt: march.confirmedAt, originalTotalMinor: 1_000, simulatedTotalMinor: 1_000 },
      ],
    });
    expect(await snapshot()).toEqual(state);
  });

  it('handles empty ranges, invalid requests and missing versions', async () => {
    const draft = await version([]);
    const range = ['2026-04-01T00:00:00Z', '2026-04-02T00:00:00Z'] as const;
    expect((await simulate(draft, ...range)).json()).toMatchObject({
      examined: 0, simulated: 0, skipped: 0, details: [], originalRevenueMinor: '0', revenueDifferencePercent: null,
    });
    expect((await simulate(randomUUID(), ...range)).statusCode).toBe(404);
    expect((await simulate(draft, ...range, 41)).statusCode).toBe(400);
    expect((await simulate(draft, ...range, 1.5)).statusCode).toBe(400);
    expect((await simulate(draft, range[1], range[0])).statusCode).toBe(400);
    expect((await simulate(draft, '2026-02-30T00:00:00Z', range[1])).statusCode).toBe(400);
    expect((await simulate(draft, range[0], '2028-04-02T00:00:00Z')).statusCode).toBe(400);
  });

  it('aggregates beyond safe JSON number range and excludes missing confirmation history', async () => {
    const owner = await customer();
    await version([], true);
    now = '2026-05-01T00:00:00.000Z';
    const maximum = Number.MAX_SAFE_INTEGER;
    await confirm(await quote(owner, maximum));
    await confirm(await quote(owner, maximum));
    const legacyQuoteId = await quote(owner, 1_000);
    const [legacyQuote] = await db.db.select().from(quotes).where(eq(quotes.id, legacyQuoteId));
    const [legacy] = await db.db.insert(orders).values({
      id: randomUUID(), customerId: owner, quoteId: legacyQuoteId, versionId: legacyQuote.versionId,
      result: legacyQuote.result, confirmedAt: new Date(Date.parse(now) + 2),
    }).returning();
    const draft = await version([fixed('new', 1)]);
    const response = await simulate(draft, now, '2026-05-02T00:00:00Z');
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      examined: 3, simulated: 2, skipped: 1, skippedByReason: { historical_inputs_unavailable: 1 },
      originalRevenueMinor: '18014398509481982', simulatedRevenueMinor: '18014398509481980',
      originalTotalDiscountMinor: '0', simulatedTotalDiscountMinor: '2', revenueDifferenceMinor: '-2',
      revenueDifferencePercent: '0.00',
      details: [expect.anything(), expect.anything(),
        { orderId: legacy.id, status: 'skipped', reason: 'historical_inputs_unavailable' }],
    });
  });

  it('reports optimiser budget exhaustion without including an approximate amount', async () => {
    const owner = await customer();
    await version([], true);
    now = '2026-06-01T00:00:00.000Z';
    const order = await confirm(await quote(owner, 1_000));
    const draft = await version([fixed('draft', 100), fixed('extra', 110)]);
    const lowBudget = buildApp({}, { db: db.db, quoteOptions: { maxNodes: 1 } });
    try {
      const response = await simulate(draft, now, '2026-06-02T00:00:00Z', 40, lowBudget);
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({
        examined: 1, simulated: 0, skipped: 1, originalRevenueMinor: '0', simulatedRevenueMinor: '0',
        skippedByReason: { pricing_budget_exceeded: 1 },
        details: [{ orderId: order.id, status: 'skipped', reason: 'pricing_budget_exceeded' }],
      });
    } finally {
      await lowBudget.close();
    }
  });
});

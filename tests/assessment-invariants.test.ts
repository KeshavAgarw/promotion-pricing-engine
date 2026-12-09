import { describe, expect, it } from 'vitest';
import { priceCart } from '../src/engine/price-cart.js';
import { calculateRefund } from '../src/engine/refund.js';
import { checkDeterminism, checkHistorical, checkPricing, checkPurchaseHistory, checkRefunds } from '../harness/assessment/invariants.js';
import { goldenCases } from '../harness/assessment/golden-cases.js';
import { randomScenario } from '../harness/assessment/data-generator.js';

function fixture(id: string) {
  const input = goldenCases.find((case_) => case_.id === id)!;
  return { input, result: priceCart(input.cart, input.rules, input.context) };
}

describe('independent checker detects intentional corruption', () => {
  const { input, result } = fixture('G28');

  it('detects an incorrect final total', () => {
    expect(checkPricing(input, { ...result, finalTotalMinor: result.finalTotalMinor + 1 }))
      .toContain('monetary.quote totals');
  });

  it('detects a missing allocation minor unit', () => {
    const units = [...structuredClone(result.breakdown.units)];
    units[0] = { ...units[0], discounts: [{ ...units[0].discounts[0], discountMinor: 332 }] };
    expect(checkPricing(input, { ...result, breakdown: { ...result.breakdown, units } }))
      .toContainEqual(expect.stringContaining('monetary.application savings'));
  });

  it('detects a negative net price', () => {
    const units = [...structuredClone(result.breakdown.units)];
    units[0] = { ...units[0], netPriceMinor: -1 };
    expect(checkPricing(input, { ...result, breakdown: { ...result.breakdown, units } }))
      .toContainEqual(expect.stringContaining('monetary.unit amounts'));
  });

  it('detects conflicting applications even when each is individually valid', () => {
    const { input, result } = fixture('G24');
    const rival = priceCart(input.cart, [input.rules[0]], input.context).applications[0];
    expect(checkPricing(input, { ...result, applications: [...result.applications, rival] }))
      .toContainEqual(expect.stringContaining('promotion.incompatible selection'));
  });

  it('detects a conditional reward whose cheaper unit has not been reserved', () => {
    const { input, result } = fixture('G39');
    expect(checkPricing(input, { ...result, applications: result.applications.filter((a) => a.ruleId === 'free') }))
      .toContainEqual(expect.stringContaining('promotion.cheapest reward'));
  });

  it('detects a restricted application using another customer history', () => {
    const { input, result } = fixture('G22');
    const { input: blocked } = fixture('G21');
    expect(checkPricing({ ...input, context: blocked.context }, result))
      .toContainEqual(expect.stringContaining('promotion.customer eligibility'));
  });

  it('detects a valid same-price result that loses the documented tie-break', () => {
    const { input } = fixture('G25');
    const wrong = priceCart(input.cart, [input.rules[0]], input.context);
    expect(checkPricing(input, wrong, true)).toContain('determinism.exhaustive tie-breaking');
  });

  it('detects a changed repeated or reordered result', () => {
    const changed = { ...result, trace: [] };
    expect(checkDeterminism(result, changed, changed))
      .toEqual(['determinism.repeat mismatch', 'determinism.rule ordering mismatch']);
  });

  it('detects a duplicate refund and a refund larger than the unit net price', () => {
    const good = calculateRefund(result.breakdown, { type: 'line', lineId: 'c' });
    expect(checkRefunds(result, [good, { ...good, refundMinor: 667 }])).toEqual([
      expect.stringContaining('refund.duplicate'), 'refund.original net price mismatch',
    ]);
  });

  const quote = { ...input, id: 'quote', versionId: 'original', algorithmVersion: '1', result };
  const version = { id: 'original', rules: input.rules };
  const replay = { id: quote.id, versionId: quote.versionId, algorithmVersion: '1', matches: true, result };

  it('detects a quote using the wrong historical or admitted rule version', () => {
    expect(checkHistorical(quote, { ...version, id: 'new' }, replay)).toContain('historical.wrong rule version');
    expect(checkHistorical(quote, version, replay, 'new')).toContain('historical.wrong rule version');
    expect(checkHistorical(quote, { ...version, rules: [] }, replay))
      .toContainEqual(expect.stringContaining('promotion.missing from rule version'));
  });

  it('detects a false replay match even when the totals agree', () => {
    expect(checkHistorical(quote, version, { ...replay, result: { ...result, trace: [] } }))
      .toContain('historical.replay mismatch');
    expect(checkHistorical(quote, version, replay)).toEqual([]);
  });

  it('detects two reconciled redemptions in one cooldown window across versions', () => {
    const { input, result } = fixture('G22');
    const customerId = input.context.customer!.customerId;
    const at = input.context.pricedAt;
    const versions = ['v1', 'v2'].map((id) => ({ id, rules: input.rules }));
    const orders = versions.map(({ id }, index) => ({
      id: `o${index}`, quoteId: `q${index}`, versionId: id, customerId, confirmedAt: at, result,
    }));
    const quotes = orders.map((order) => ({
      id: order.quoteId, versionId: order.versionId, algorithmVersion: '1',
      cart: input.cart, context: input.context, result,
    }));
    const visits = orders.map((order) => ({ orderId: order.id, customerId, visitedAt: at }));
    const redemptions = orders.map((order) => ({
      orderId: order.id, quoteId: order.quoteId, customerId, versionId: order.versionId, ruleId: 'once', redeemedAt: at,
    }));
    expect(checkPurchaseHistory({ orders: orders.slice(0, 1), quotes, versions,
      visits: visits.slice(0, 1), redemptions: redemptions.slice(0, 1) })).toEqual([]);
    expect(checkPurchaseHistory({ orders, quotes, versions, visits, redemptions }))
      .toEqual(['distributed.cooldown duplicate redemption']);
    expect(checkPurchaseHistory({ orders, quotes, versions, visits: [], redemptions }))
      .toContain('distributed.visit reconciliation');
  });
});

it('checks 250 seeded complete rule cases against independent exact pricing and refunds', () => {
  const seed = 7265;
  for (let index = 0; index < 250; index++) {
    const input = randomScenario(seed, index);
    const result = priceCart(input.cart, input.rules, input.context);
    const shuffled = priceCart(input.cart, [...input.rules].reverse(), input.context);
    expect(checkPricing(input, result, true), `seed=${seed} index=${index}`).toEqual([]);
    expect(checkDeterminism(result, priceCart(input.cart, input.rules, input.context), shuffled)).toEqual([]);
    const returned: string[] = [];
    const refunds = [...result.breakdown.units].reverse().map(({ unitId }) => {
      const refund = calculateRefund(result.breakdown, { type: 'units', unitIds: [unitId] }, returned);
      returned.push(unitId);
      return refund;
    });
    expect(checkRefunds(result, refunds, true)).toEqual([]);
  }
});

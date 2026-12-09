import fc from 'fast-check';
import { expect, it } from 'vitest';
import { checkDeterminism, checkPricing, checkRefunds } from '../harness/assessment/invariants.js';
import { priceCart } from '../src/engine/price-cart.js';
import { calculateRefund } from '../src/engine/refund.js';
import type { RefundResult } from '../src/types/breakdown.js';
import type { PricingContext } from '../src/types/pricing.js';
import type { PromotionRule, UnitSelector } from '../src/types/promotion.js';

const product = (productId: string): UnitSelector => ({ kind: 'product', productId });
const category = { kind: 'category', category: 'clothing' } as const;
const context: PricingContext = {
  pricedAt: '2026-03-15T12:00:00.000Z',
  customer: { customerId: 'property-customer', completedVisits: ['2026-03-12T12:00:00.000Z'], redemptions: [
    { ruleId: 'fixed', redeemedAt: '2026-03-10T12:00:00.000Z' },
  ] },
};

function inputs(small: boolean) {
  const money = fc.integer({ min: 0, max: 499 });
  const metadata = fc.record({
    priority: fc.integer({ min: -2, max: 2 }),
    stackable: fc.boolean(),
    exclusivityGroup: fc.option(fc.constant('exclusive'), { nil: undefined }),
  });
  return fc.record({
    a: money,
    b: money,
    quantityA: fc.integer({ min: 1, max: small ? 2 : 3 }),
    quantityB: fc.integer({ min: 1, max: small ? 1 : 3 }),
    fixedAmount: fc.integer({ min: 1, max: 500 }),
    basisPoints: fc.integer({ min: 1, max: 10_000 }),
    threshold: fc.integer({ min: 1, max: 499 }),
    bundlePriceMinor: money,
    orderAmount: fc.integer({ min: 1, max: 500 }),
    rules: fc.tuple(metadata, metadata, metadata, metadata, metadata),
    enabled: fc.tuple(fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean()),
    restricted: fc.boolean(),
    sameRewardCategory: fc.boolean(),
    orderPercentage: fc.boolean(),
    refundRanks: fc.array(fc.integer(), { minLength: 6, maxLength: 6 }),
  }).map((data) => {
    const cart = { lines: [
      { id: 'a', productId: 'a', category: 'clothing', quantity: data.quantityA, unitPriceMinor: data.a },
      { id: 'b', productId: 'b', category: 'clothing', quantity: data.quantityB, unitPriceMinor: data.b },
    ] };
    const rules: PromotionRule[] = [
      { ...data.rules[0], id: 'fixed', type: 'fixed', selector: category, amountMinor: data.fixedAmount,
        ...(data.restricted && { eligibility: { oncePer30Days: true } }) },
      { ...data.rules[1], id: 'pct', type: 'percentage', selector: product('a'), basisPoints: data.basisPoints },
      { ...data.rules[2], id: 'bundle', type: 'bundle', bundlePriceMinor: data.bundlePriceMinor,
        items: [{ selector: product('a'), quantity: 1 }, { selector: product('b'), quantity: 1 }] },
      { ...data.rules[3], id: 'free', type: 'buyXGetY', buy: { selector: product('a'), quantity: 1 },
        reward: { selector: data.sameRewardCategory ? category : product('b'), quantity: 1 } },
      { ...data.rules[4], id: 'order', type: 'spendThreshold', thresholdMinor: data.threshold,
        discount: data.orderPercentage ? { type: 'percentage', basisPoints: data.basisPoints }
          : { type: 'fixed', amountMinor: data.orderAmount } },
    ];
    return { cart, rules: rules.filter((_, index) => data.enabled[index]), context, refundRanks: data.refundRanks };
  });
}

function verify(small: boolean, seed: number, numRuns: number) {
  fc.assert(fc.property(inputs(small), ({ refundRanks, ...input }) => {
    const { cart, rules, context: pricingContext } = input;
    const result = priceCart(cart, rules, pricingContext);
    expect(checkPricing(input, result, small)).toEqual([]);
    expect(checkDeterminism(result, priceCart(cart, rules, pricingContext),
      priceCart(cart, [...rules].reverse(), pricingContext))).toEqual([]);

    const unitIds = result.breakdown.units.map(({ unitId }) => unitId);
    const shuffled = unitIds.map((id, index) => ({ id, rank: refundRanks[index] }))
      .sort((a, b) => a.rank - b.rank).map(({ id }) => id);
    for (const ids of [unitIds, shuffled]) {
      const history: RefundResult[] = [];
      for (const unitId of ids) {
        history.push(calculateRefund(result.breakdown, { type: 'units', unitIds: [unitId] },
          history.flatMap((refund) => refund.unitIds)));
      }
      expect(checkRefunds(result, history, true)).toEqual([]);
    }
  }), {
    seed: process.env.FC_SEED === undefined ? seed : Number(process.env.FC_SEED),
    path: process.env.FC_PATH,
    numRuns,
  });
}

it('reconciles 1,500 generated financial cases', () => verify(false, 901_501, 1_500), 30_000);
it('reconciles 500 small cases against the independent exhaustive solver', () => verify(true, 900_502, 500), 30_000);

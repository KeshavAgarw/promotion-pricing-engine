import { describe, expect, it } from 'vitest';
import { allocateDiscounts } from '../src/engine/allocation.js';
import { cartUnitId } from '../src/engine/cart.js';
import { priceCart } from '../src/engine/price-cart.js';
import { calculateRefund } from '../src/engine/refund.js';
import type { Cart } from '../src/types/cart.js';
import type { PromotionRule } from '../src/types/promotion.js';

const context = {
  pricedAt: '2026-03-15T12:00:00Z',
  customer: { customerId: 'customer', completedVisits: [], redemptions: [] },
};
const metadata = { priority: 0, stackable: true };
const product = (productId: string) => ({ kind: 'product' as const, productId });
const cart = (...entries: [string, number, number?][]): Cart => ({
  lines: entries.map(([id, unitPriceMinor, quantity = 1]) =>
    ({ id, productId: id, category: 'catalog', quantity, unitPriceMinor })),
});
const fixed = (id: string, target: string, amountMinor: number) => ({
  ...metadata, id, type: 'fixed' as const, selector: product(target), amountMinor,
});
const percent = (id: string, target: string, basisPoints: number) => ({
  ...metadata, id, type: 'percentage' as const, selector: product(target), basisPoints,
});
const order = (id: string, amountMinor: number) => ({
  ...metadata, id, type: 'spendThreshold' as const, thresholdMinor: 1,
  discount: { type: 'fixed' as const, amountMinor },
});

describe('discount allocation', () => {
  it('assigns an equal-remainder cent to the last input line and refunds its original net price', () => {
    const quote = priceCart(cart(['c', 1_000], ['b', 1_000], ['a', 1_000]), [order('order', 1_000)], context);
    expect(quote.breakdown.lines.map(({ totalDiscountMinor }) => totalDiscountMinor)).toEqual([333, 333, 334]);
    expect(quote.breakdown.lines[2]).toEqual({
      lineId: 'a', productId: 'a', quantity: 1, originalSubtotalMinor: 1_000,
      totalDiscountMinor: 334, finalSubtotalMinor: 666,
    });
    expect(calculateRefund(quote.breakdown, { type: 'line', lineId: 'a' }))
      .toEqual({ refundMinor: 666, unitIds: [cartUnitId('a', 0)] });
  });

  it('distributes proportionally by price, then by the largest remainder', () => {
    const { breakdown } = priceCart(cart(['a', 100], ['b', 200], ['c', 300]), [order('order', 101)], context);
    expect(breakdown.units.map(({ totalDiscountMinor }) => totalDiscountMinor)).toEqual([17, 34, 50]);
  });

  it('breaks unit ties by numeric index and rolls up uneven line quantities', () => {
    const { breakdown } = priceCart(cart(['a', 100, 2], ['b', 100, 12]), [order('order', 2)], context);
    expect(breakdown.units.filter((unit) => unit.totalDiscountMinor).map(({ unitId }) => unitId))
      .toEqual([cartUnitId('b', 10), cartUnitId('b', 11)]);
    expect(breakdown.lines.map(({ totalDiscountMinor }) => totalDiscountMinor)).toEqual([0, 2]);
  });

  it('allocates fixed, percentage and customer-limited discounts to their selected units', () => {
    const { breakdown } = priceCart(cart(['a', 500, 2], ['b', 201]), [
      { ...fixed('once', 'a', 99), eligibility: { oncePer30Days: true } },
      percent('percent', 'b', 5_000),
    ], context);
    expect(breakdown.units.map(({ totalDiscountMinor }) => totalDiscountMinor)).toEqual([99, 0, 100]);
    expect(breakdown.units[0].discounts[0]).toMatchObject({ ruleId: 'once', discountMinor: 99 });
    expect(breakdown.units[2].discounts[0]).toMatchObject({ ruleId: 'percent', discountMinor: 100 });
  });

  it('allocates Buy X Get Y savings only to the reward', () => {
    const quote = priceCart(cart(['shirt', 1_000], ['cap', 400]), [{
      ...metadata, id: 'free-cap', type: 'buyXGetY',
      buy: { selector: product('shirt'), quantity: 1 }, reward: { selector: product('cap'), quantity: 1 },
    }], context);
    expect(quote.breakdown.units.map(({ netPriceMinor }) => netPriceMinor)).toEqual([1_000, 0]);
    expect(quote.breakdown.units[0].discounts).toEqual([]);
    expect(quote.breakdown.units[1].discounts).toEqual([{
      applicationId: quote.applications[0].id, ruleId: 'free-cap', discountMinor: 400,
    }]);
  });

  it('allocates a bundle discount in proportion to its component prices', () => {
    const { breakdown } = priceCart(cart(['a', 100], ['b', 300], ['outside', 200]), [{
      ...metadata, id: 'bundle', type: 'bundle', bundlePriceMinor: 299,
      items: ['a', 'b'].map((id) => ({ selector: product(id), quantity: 1 })),
    }], context);
    expect(breakdown.units.map(({ totalDiscountMinor }) => totalDiscountMinor)).toEqual([25, 76, 0]);
  });

  it('applies item discounts before order discounts regardless of display priority', () => {
    const quote = priceCart(cart(['a', 100], ['b', 200]), [
      fixed('item', 'a', 50), { ...order('order', 100), priority: 999 },
    ], context);
    expect(quote.applications.map(({ ruleId }) => ruleId)).toEqual(['order', 'item']);
    expect(quote.breakdown.units.map(({ netPriceMinor }) => netPriceMinor)).toEqual([30, 120]);
    expect(quote.breakdown.units[0].discounts.map(({ ruleId }) => ruleId)).toEqual(['item', 'order']);
  });

  it('uses capped applied savings for stacked item and order offers', () => {
    const quote = priceCart(cart(['zero', 0], ['a', 100], ['b', 3]), [
      { ...fixed('larger', 'a', 70), priority: 8 },
      { ...fixed('smaller', 'a', 60), priority: 7 },
      order('order', 200),
    ], context);
    expect(quote.finalTotalMinor).toBe(0);
    expect(quote.breakdown.units.map(({ netPriceMinor }) => netPriceMinor)).toEqual([0, 0, 0]);
    expect(quote.breakdown.units.map(({ discounts }) => discounts.map(({ discountMinor }) => discountMinor)))
      .toEqual([[], [70, 30], [3]]);
  });

  it('uses remaining prices for successive order offers', () => {
    const { breakdown } = priceCart(cart(['a', 1], ['b', 2], ['c', 3]), [
      order('larger', 2), order('smaller', 1),
    ], context);
    expect(breakdown.units.map(({ netPriceMinor }) => netPriceMinor)).toEqual([1, 1, 1]);
    expect(breakdown.units[2].discounts.map(({ ruleId }) => ruleId)).toEqual(['larger', 'smaller']);
  });

  it('handles zero-priced units and zero discounts', () => {
    const { breakdown } = priceCart(cart(['free', 0], ['paid', 500]), [], context);
    expect(breakdown.units.map(({ netPriceMinor, discounts }) => [netPriceMinor, discounts]))
      .toEqual([[0, []], [500, []]]);
    expect(priceCart(cart(), [order('order', 10)], context).breakdown).toEqual({ lines: [], units: [] });
  });

  it('preserves safe monetary values when proportional products exceed safe-integer range', () => {
    const total = Number.MAX_SAFE_INTEGER;
    const quote = priceCart(cart(['a', (total - 1) / 2], ['b', (total + 1) / 2]),
      [order('large', total - 2)], context);
    expect(quote.totalDiscountMinor).toBe(total - 2);
    expect(quote.breakdown.units.map(({ netPriceMinor }) => netPriceMinor)).toEqual([1, 1]);
    expect(calculateRefund(quote.breakdown, { type: 'order' }).refundMinor).toBe(2);
  });

  it('guards against inconsistent optimiser output instead of creating an over-discount', () => {
    const source = cart(['a', 100]);
    const quote = priceCart(source, [order('order', 50)], context);
    expect(() => allocateDiscounts(source, [{ candidate: quote.applications[0], appliedSavingsMinor: 101 }]))
      .toThrow(/allocation capacity/);
  });
});

describe('immutable unit refunds', () => {
  const { breakdown } = priceCart(cart(['a', 100, 3], ['b', 20]), [order('order', 1)], context);
  const id = (index: number) => cartUnitId('a', index);

  it('chooses earliest unrefunded units for quantity returns, then refunds the rest of a line', () => {
    const first = calculateRefund(breakdown, { type: 'lineQuantity', lineId: 'a', quantity: 1 });
    expect(first).toEqual({ unitIds: [id(0)], refundMinor: 100 });
    const second = calculateRefund(breakdown, { type: 'units', unitIds: [id(1)] }, first.unitIds);
    expect(second.refundMinor).toBe(100);
    const third = calculateRefund(breakdown, { type: 'line', lineId: 'a' }, [...first.unitIds, ...second.unitIds]);
    expect(third).toEqual({ unitIds: [id(2)], refundMinor: 99 });
    const last = calculateRefund(breakdown, { type: 'order' }, [id(0), id(1), id(2)]);
    expect(last.refundMinor).toBe(20);
  });

  it('returns explicit units in quote order and supports a full-order refund', () => {
    expect(calculateRefund(breakdown, { type: 'units', unitIds: [id(2), id(0)] }))
      .toEqual({ refundMinor: 199, unitIds: [id(0), id(2)] });
    expect(calculateRefund(breakdown, { type: 'order' }).refundMinor).toBe(319);
    expect(calculateRefund({ units: [], lines: [] }, { type: 'order' }))
      .toEqual({ unitIds: [], refundMinor: 0 });
  });

  it('rejects duplicate refunds and invalid history', () => {
    expect(() => calculateRefund(breakdown, { type: 'units', unitIds: [id(0), id(0)] }))
      .toThrow(/Duplicate/);
    expect(() => calculateRefund(breakdown, { type: 'units', unitIds: [id(0)] }, [id(0)]))
      .toThrow(/already refunded/);
    expect(() => calculateRefund(breakdown, { type: 'order' }, [id(0), id(0)])).toThrow(/Duplicate/);
    expect(() => calculateRefund(breakdown, { type: 'order' }, ['unknown'])).toThrow(/Unknown/);
    expect(() => calculateRefund(breakdown, { type: 'order' }, breakdown.units.map(({ unitId }) => unitId)))
      .toThrow(/no remaining/);
  });

  it('rejects unknown units and lines, empty requests, and invalid or excessive quantities', () => {
    expect(() => calculateRefund(breakdown, { type: 'units', unitIds: ['unknown'] })).toThrow(/Unknown/);
    expect(() => calculateRefund(breakdown, { type: 'units', unitIds: [] })).toThrow(/at least one/);
    expect(() => calculateRefund(breakdown, { type: 'line', lineId: 'unknown' })).toThrow(/Unknown/);
    for (const quantity of [0, -1, 1.5, NaN, Infinity, 3]) {
      expect(() => calculateRefund(breakdown, { type: 'lineQuantity', lineId: 'a', quantity }, [id(0)]))
        .toThrow(/quantity/);
    }
  });
});

it('conserves money across 2,000 seeded quotes and two different refund orders per quote', () => {
  let seed = 0x54c09b37;
  const random = (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * limit);
  };
  const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

  for (let iteration = 0; iteration < 2_000; iteration++) {
    const entries: [string, number, number?][] = Array.from({ length: 1 + random(4) }, (_, index) =>
      [String(index), random(400), 1 + random(3)]);
    const source = cart(...entries);
    const rules: PromotionRule[] = [
      { ...fixed('fixed', '0', 1 + random(500)), eligibility: { oncePer30Days: true } },
      percent('percent', String(random(entries.length)), 1 + random(10_000)),
      order('order-a', 1 + random(800)),
      order('order-b', 1 + random(800)),
    ];
    if (entries.length > 1 && iteration % 2 === 0) {
      rules.push({ ...metadata, id: 'bundle', type: 'bundle', bundlePriceMinor: random(300),
        items: ['0', '1'].map((id) => ({ selector: product(id), quantity: 1 })) });
    } else if (entries.length > 1) {
      rules.push({ ...metadata, id: 'buy', type: 'buyXGetY',
        buy: { selector: product('0'), quantity: 1 }, reward: { selector: product('1'), quantity: 1 } });
    }
    const quote = priceCart(source, rules, context);
    const { lines, units } = quote.breakdown;
    expect(priceCart(source, [...rules].reverse(), context)).toEqual(quote);
    expect(sum(units.map((unit) => unit.totalDiscountMinor))).toBe(quote.totalDiscountMinor);
    expect(sum(lines.map((line) => line.totalDiscountMinor))).toBe(quote.totalDiscountMinor);
    expect(sum(units.map((unit) => unit.netPriceMinor))).toBe(quote.finalTotalMinor);
    expect(sum(lines.map((line) => line.finalSubtotalMinor))).toBe(quote.finalTotalMinor);
    expect(sum(lines.map((line) => line.originalSubtotalMinor))).toBe(quote.originalSubtotalMinor);
    for (const line of lines) {
      expect(line.finalSubtotalMinor).toBeGreaterThanOrEqual(0);
      expect(line.originalSubtotalMinor - line.totalDiscountMinor).toBe(line.finalSubtotalMinor);
    }
    for (const unit of units) {
      expect(unit.netPriceMinor).toBeGreaterThanOrEqual(0);
      expect(unit.originalPriceMinor - sum(unit.discounts.map((d) => d.discountMinor))).toBe(unit.netPriceMinor);
      expect(unit.discounts.every((d) => Number.isSafeInteger(d.discountMinor) && d.discountMinor > 0)).toBe(true);
    }
    for (const application of quote.applications) {
      expect(sum(units.flatMap((unit) => unit.discounts)
        .filter((discount) => discount.applicationId === application.id)
        .map((discount) => discount.discountMinor))).toBe(application.appliedSavingsMinor);
    }

    const shuffled = units.map(({ unitId }) => unitId);
    for (let index = shuffled.length - 1; index > 0; index--) {
      const other = random(index + 1);
      [shuffled[index], shuffled[other]] = [shuffled[other], shuffled[index]];
    }
    for (const sequence of [shuffled, [...shuffled].reverse()]) {
      const history: string[] = [];
      let refunded = 0;
      for (const unitId of sequence) {
        refunded += calculateRefund(quote.breakdown, { type: 'units', unitIds: [unitId] }, history).refundMinor;
        history.push(unitId);
      }
      expect(refunded).toBe(quote.finalTotalMinor);
    }
  }
});

import { describe, expect, it } from 'vitest';
import { priceCart } from '../src/engine/price-cart.js';
import { compileSnapshot } from '../src/services/rule-snapshot.js';
import type { Cart } from '../src/types/cart.js';
import type { PricingContext } from '../src/types/pricing.js';
import type { PromotionRule } from '../src/types/promotion.js';

const product = (productId: string) => ({ kind: 'product' as const, productId });
const category = { kind: 'category' as const, category: 'food' };
const metadata = { priority: 0, stackable: true };
const fixed = { ...metadata, id: 'fixed', type: 'fixed', selector: product('a'), amountMinor: 10 } as const;
const rules: PromotionRule[] = [
  fixed,
  { ...fixed, id: 'missing-customer', selector: product('missing'), eligibility: { nthVisitInMonth: 2 } },
  { ...metadata, id: 'percent', type: 'percentage', selector: category, basisPoints: 1_000 },
  { ...metadata, id: 'bundle', type: 'bundle', bundlePriceMinor: 150,
    items: [{ selector: product('a'), quantity: 1 }, { selector: product('b'), quantity: 1 }] },
  { ...metadata, id: 'buy', type: 'buyXGetY', buy: { selector: product('b'), quantity: 1 },
    reward: { selector: category, quantity: 1 } },
  { ...metadata, id: 'order', type: 'spendThreshold', thresholdMinor: 100,
    discount: { type: 'fixed', amountMinor: 5 } },
];

describe('compiled rule snapshots', () => {
  it('copies and deeply freezes rules and leaves the input untouched', () => {
    const source = [{ ...fixed, selector: product('a') }];
    const snapshot = compileSnapshot('version', source);
    source[0].selector.productId = 'other';
    expect(snapshot.rules[0]).toEqual(fixed);
    expect(Object.isFrozen(snapshot.rules)).toBe(true);
    expect(Object.isFrozen(snapshot.rules[0])).toBe(true);
    expect(Object.isFrozen(snapshot.rules[0].type === 'fixed' && snapshot.rules[0].selector)).toBe(true);
  });

  it('matches the entire unindexed result across cart combinations and customer histories', () => {
    const snapshot = compileSnapshot('version', rules);
    for (let index = 0; index < 240; index++) {
      const cart: Cart = { lines: [0, 1, 2].filter((bit) => index & (1 << bit)).map((bit) => ({
        id: String(bit), productId: ['a', 'b', 'c'][bit], category: index % 2 ? 'food' : 'other',
        quantity: 1 + index % 3, unitPriceMinor: 25 + (index * (bit + 1)) % 200,
      })) };
      const context: PricingContext = {
        pricedAt: '2026-03-10T12:00:00Z',
        ...(index % 3 ? {} : { customer: { customerId: 'test', completedVisits: ['2026-03-09T12:00:00Z'], redemptions: [] } }),
      };
      const indexed = snapshot.forCart(cart, context);
      expect(priceCart(cart, indexed.rules, context, indexed)).toEqual(priceCart(cart, rules, context));
    }
    const zero = snapshot.forCart({ lines: [] }, { pricedAt: '2026-03-10T12:00:00Z' });
    expect(zero.rules.map((rule) => rule.id)).toEqual(['order']);
  });
});

import { describe, expect, it } from 'vitest';
import { expandCart } from '../src/engine/cart.js';
import { generatePromotionCandidates as generate } from '../src/engine/candidate-generator.js';
import type { Cart, CartLine } from '../src/types/cart.js';
import type { PricingContext } from '../src/types/pricing.js';
import type { PromotionRule, UnitSelector } from '../src/types/promotion.js';

const context: PricingContext = { pricedAt: '2026-03-15T12:00:00Z' };
const metadata = { priority: 10, stackable: true };
const product = (productId: string): UnitSelector => ({ kind: 'product', productId });
const category = (category: string): UnitSelector => ({ kind: 'category', category });
const line = (id: string, productId: string, unitPriceMinor: number, quantity = 1): CartLine =>
  ({ id, productId, category: 'clothing', unitPriceMinor, quantity });

const fixed = {
  ...metadata, id: 'fixed', type: 'fixed', selector: product('shirt'), amountMinor: 500,
} satisfies PromotionRule;
const percent = {
  ...metadata, id: 'percent', type: 'percentage', selector: category('clothing'), basisPoints: 4_000,
} satisfies PromotionRule;
const freeCap = {
  ...metadata, id: 'free-cap', type: 'buyXGetY',
  buy: { selector: product('shirt'), quantity: 2 },
  reward: { selector: product('cap'), quantity: 1 },
} satisfies PromotionRule;
const bundle = {
  ...metadata, id: 'bundle', type: 'bundle', bundlePriceMinor: 2_500,
  items: [
    { selector: product('shirt'), quantity: 1 },
    { selector: category('clothing'), quantity: 1 },
  ],
} satisfies PromotionRule;
const threshold = {
  ...metadata, id: 'threshold', type: 'spendThreshold', thresholdMinor: 5_000,
  discount: { type: 'fixed', amountMinor: 1_000 },
} satisfies PromotionRule;

const unitId = (lineId: string, index = 0) => JSON.stringify([lineId, index]);
const cart = (...lines: CartLine[]): Cart => ({ lines });

function customerContext(
  completedVisits: readonly string[],
  redemptions: NonNullable<PricingContext['customer']>['redemptions'] = [],
): PricingContext {
  return { ...context, customer: { customerId: 'customer', completedVisits, redemptions } };
}

describe('cart units and item discounts', () => {
  it('assigns stable distinct IDs to units from multiple lines of the same product', () => {
    const first = line('shirt:[]', 'shirt', 2_000, 2);
    const second = line('shirt', 'shirt', 1_500);
    const units = expandCart(cart(first, second));
    expect(units).toEqual(expandCart(cart(second, first)));
    expect(new Set(units.map(({ id }) => id))).toEqual(
      new Set([unitId(first.id), unitId(first.id, 1), unitId(second.id)]),
    );
  });

  it('matches product and category selectors independently and carries stacking metadata', () => {
    const shoes = { ...line('shoes', 'shoe', 3_000), category: 'footwear' };
    const { candidates } = generate(cart(line('a', 'shirt', 2_000), line('b', 'cap', 1_000), shoes), [
      { ...fixed, stackable: false, exclusivityGroup: 'sale' }, percent,
    ], context);

    expect(candidates).toMatchObject([
      { ruleId: 'fixed', savingsMinor: 500, consumedUnitIds: [unitId('a')],
        priority: 10, stackable: false, exclusivityGroup: 'sale' },
      { ruleId: 'percent', savingsMinor: 800, consumedUnitIds: [unitId('a')] },
      { ruleId: 'percent', savingsMinor: 400, consumedUnitIds: [unitId('b')] },
    ]);
  });

  it('floors each percentage saving and caps fixed discounts at the unit price', () => {
    const { candidates } = generate(cart(line('a', 'shirt', 3, 2)), [
      fixed, { ...percent, basisPoints: 5_000 },
    ], context);
    expect(candidates.map(({ savingsMinor }) => savingsMinor)).toEqual([3, 3, 1, 1]);
  });

  it('calculates percentages exactly even when the intermediate product is unsafe', () => {
    const { candidates } = generate(cart(line('a', 'shirt', Number.MAX_SAFE_INTEGER)), [
      { ...percent, basisPoints: 9_999 },
    ], context);
    expect(candidates[0].savingsMinor).toBe(9_006_298_534_815_516);
  });

  it('returns deterministic reasons for unmatched and zero-saving rules', () => {
    const { rejections } = generate(cart(line('c', 'cap', 1)), [percent, fixed], context);
    expect(rejections).toEqual([
      { ruleId: 'fixed', reason: 'no_matching_units' },
      { ruleId: 'percent', reason: 'no_savings' },
    ]);
  });
});

describe('Buy X Get Y', () => {
  it('exposes the $10 free cap and both $8 shirt alternatives without choosing a winner', () => {
    const { candidates } = generate(cart(line('shirts', 'shirt', 2_000, 2), line('cap', 'cap', 1_000)), [
      freeCap, { ...percent, selector: product('shirt') },
    ], context);
    expect(candidates).toMatchObject([
      { ruleId: 'free-cap', savingsMinor: 1_000, consumedUnitIds: [
        unitId('cap'), unitId('shirts'), unitId('shirts', 1),
      ], rewardUnitIds: [unitId('cap')] },
      { ruleId: 'percent', savingsMinor: 800, consumedUnitIds: [unitId('shirts')] },
      { ruleId: 'percent', savingsMinor: 800, consumedUnitIds: [unitId('shirts', 1)] },
    ]);
    expect(candidates.filter(({ ruleId }) => ruleId === 'percent')
      .reduce((total, { savingsMinor }) => total + savingsMinor, 0)).toBe(1_600);
  });

  it('uses the cheapest Y rewards and keeps all combinations tied at the cutoff', () => {
    const { candidates } = generate(cart(
      line('shirt', 'shirt', 2_000), line('cheap', 'cap', 300), line('tie', 'cap', 500, 2),
      line('expensive', 'cap', 1_000),
    ), [{
      ...freeCap, buy: { ...freeCap.buy, quantity: 1 }, reward: { ...freeCap.reward, quantity: 2 },
    }], context);
    expect(candidates).toMatchObject([
      { savingsMinor: 800, rewardUnitIds: [unitId('cheap'), unitId('tie')] },
      { savingsMinor: 800, rewardUnitIds: [unitId('cheap'), unitId('tie', 1)] },
    ]);
    expect(candidates.every(({ consumedUnitIds }) => consumedUnitIds.includes(unitId('shirt')))).toBe(true);
  });

  it('preserves qualifying alternatives when buy and reward selectors overlap', () => {
    const source = cart(line('a', 'shirt', 100), line('b', 'shirt', 200), line('c', 'shirt', 300));
    const { candidates } = generate(source, [{
      ...freeCap, buy: { selector: product('shirt'), quantity: 1 },
      reward: { selector: product('shirt'), quantity: 1 },
    }], context);
    expect(candidates).toMatchObject([
      { savingsMinor: 100, consumedUnitIds: [unitId('a'), unitId('b')], rewardUnitIds: [unitId('a')] },
      { savingsMinor: 100, consumedUnitIds: [unitId('a'), unitId('c')], rewardUnitIds: [unitId('a')] },
    ]);
  });

  it('requires distinct units to fill qualifying and reward roles', () => {
    const { rejections } = generate(cart(line('a', 'shirt', 100)), [{
      ...freeCap, buy: { selector: product('shirt'), quantity: 1 },
      reward: { selector: product('shirt'), quantity: 1 },
    }], context);
    expect(rejections).toEqual([{ ruleId: 'free-cap', reason: 'insufficient_units' }]);
  });

  it('fails explicitly when the search budget is exceeded', () => {
    expect(() => generate(cart(line('a', 'shirt', 100, 30), line('cap', 'cap', 100)), [{
      ...freeCap, buy: { selector: product('shirt'), quantity: 12 },
    }], context)).toThrow(/exceeds 100000 steps/);
  });
});

describe('bundles and spend thresholds', () => {
  it('preserves different bundle memberships and deduplicates alternate slot assignments', () => {
    const { candidates } = generate(cart(line('shirts', 'shirt', 2_000, 2), line('cap', 'cap', 1_000)), [
      bundle,
    ], context);
    expect(candidates).toHaveLength(3);
    expect(candidates.map(({ savingsMinor }) => savingsMinor).sort((a, b) => a - b))
      .toEqual([500, 500, 1_500]);
    expect(new Set(candidates.map(({ id }) => id)).size).toBe(3);
  });

  it('rejects bundles without a distinct unit per slot or without savings', () => {
    expect(generate(cart(line('shirt', 'shirt', 2_000)), [bundle], context).rejections)
      .toEqual([{ ruleId: 'bundle', reason: 'insufficient_units' }]);
    expect(generate(cart(line('shirt', 'shirt', 2_000), line('cap', 'cap', 500)), [bundle], context)
      .rejections).toEqual([{ ruleId: 'bundle', reason: 'no_savings' }]);
  });

  it('uses the original subtotal and treats the threshold boundary as inclusive', () => {
    expect(generate(cart(line('a', 'shirt', 4_999)), [threshold], context).rejections)
      .toEqual([{ ruleId: 'threshold', reason: 'threshold_not_met' }]);
    expect(generate(cart(line('a', 'shirt', 5_000)), [fixed, threshold], context).candidates)
      .toMatchObject([
        { ruleId: 'fixed', savingsMinor: 500 },
        { ruleId: 'threshold', scope: 'order', savingsMinor: 1_000, consumedUnitIds: [] },
      ]);
  });

  it('supports percentage order discounts and caps fixed order discounts at subtotal', () => {
    const { candidates } = generate(cart(line('a', 'shirt', 5_001)), [
      { ...threshold, discount: { type: 'fixed', amountMinor: 10_000 } },
      { ...threshold, id: 'threshold-percent', discount: { type: 'percentage', basisPoints: 5_000 } },
    ], context);
    expect(candidates.map(({ savingsMinor }) => savingsMinor)).toEqual([5_001, 2_500]);
  });
});

describe('customer conditions', () => {
  const visitRule = { ...fixed, eligibility: { nthVisitInMonth: 2 } };
  const cooldownRule = { ...percent, eligibility: { oncePer30Days: true } };
  const order = cart(line('a', 'shirt', 2_000));

  it('counts the current visit plus prior completed visits in the same UTC month', () => {
    const history = customerContext(['2026-02-28T23:59:59Z', '2026-03-01T00:00:00Z',
      '2026-03-15T12:00:00Z', '2026-03-20T00:00:00Z']);
    expect(generate(order, [visitRule], history).candidates).toHaveLength(1);
    expect(generate(order, [visitRule], customerContext(['2026-03-01T00:00:00Z',
      '2026-03-02T00:00:00Z'])).rejections).toEqual([{ ruleId: 'fixed', reason: 'nth_visit_not_met' }]);
    expect(generate(order, [visitRule], context).rejections)
      .toEqual([{ ruleId: 'fixed', reason: 'customer_required' }]);
  });

  it('blocks until exactly 30 days since redemption for the same rule', () => {
    const before = { ruleId: 'percent', redeemedAt: '2026-02-13T12:00:00.001Z' };
    const exact = { ...before, redeemedAt: '2026-02-13T12:00:00Z' };
    expect(generate(order, [cooldownRule], customerContext([], [before])).rejections)
      .toEqual([{ ruleId: 'percent', reason: 'cooldown_active' }]);
    expect(generate(order, [cooldownRule], customerContext([], [exact])).candidates)
      .toMatchObject([{ maxApplicationsPerQuote: 1 }]);
    expect(generate(order, [cooldownRule], customerContext([], [
      { ...before, ruleId: 'another-rule' },
      { ...before, redeemedAt: '2026-03-16T00:00:00Z' },
    ])).candidates).toHaveLength(1);
  });

  it('combines customer conditions on the same benefit and blocks same-instant redemptions', () => {
    const rule = { ...threshold, eligibility: { nthVisitInMonth: 2, oncePer30Days: true } };
    const visits = ['2026-03-01T00:00:00Z'];
    const eligible = cart(line('a', 'shirt', 5_000));
    expect(generate(eligible, [rule], customerContext(visits)).candidates).toHaveLength(1);
    expect(generate(eligible, [rule], customerContext(visits, [
      { ruleId: rule.id, redeemedAt: context.pricedAt },
    ])).rejections).toEqual([{ ruleId: rule.id, reason: 'cooldown_active' }]);
  });
});

describe('validation and deterministic output', () => {
  it.each([0, -1, 0.5, 101, NaN])('rejects invalid quantity %s', (quantity) => {
    expect(() => expandCart(cart(line('a', 'shirt', 100, quantity)))).toThrow(/quantity/);
  });

  it.each([-1, 1.1, Infinity, Number.MAX_SAFE_INTEGER + 1])('rejects invalid price %s', (price) => {
    expect(() => expandCart(cart(line('a', 'shirt', price)))).toThrow(/unitPriceMinor/);
  });

  it('rejects duplicate IDs, unsafe subtotals, and too many units across lines', () => {
    expect(() => expandCart(cart(line('a', 'shirt', 100), line('a', 'cap', 100)))).toThrow(/Duplicate/);
    expect(() => expandCart(cart(line('a', 'shirt', Number.MAX_SAFE_INTEGER, 2)))).toThrow(/subtotal/);
    expect(() => expandCart(cart(line('a', 'shirt', 100, 100), line('b', 'cap', 100)))).toThrow(/limit/);
    expect(() => generate(cart(), [fixed, fixed], context)).toThrow(/Duplicate rule ID/);
  });

  it.each([
    [{ ...percent, basisPoints: 10_001 }, /basisPoints/],
    [{ ...percent, basisPoints: 10.5 }, /basisPoints/],
    [{ ...percent, basisPoints: 0 }, /basisPoints/],
    [{ ...fixed, amountMinor: -1 }, /amountMinor/],
    [{ ...bundle, items: [] }, /at least two/],
    [{ ...bundle, bundlePriceMinor: -1 }, /bundlePriceMinor/],
    [{ ...freeCap, reward: { ...freeCap.reward, quantity: 0 } }, /requirement.quantity/],
    [{ ...threshold, thresholdMinor: 0 }, /thresholdMinor/],
    [{ ...fixed, selector: { kind: 'product' } }, /productId/],
    [{ ...fixed, stackable: 'yes' }, /stackable/],
  ])('rejects malformed rule JSON %#', (rule, message) => {
    expect(() => generate(cart(), [JSON.parse(JSON.stringify(rule))], context)).toThrow(message);
  });

  it('rejects malformed timestamps and invalid customer conditions', () => {
    expect(() => generate(cart(), [], { pricedAt: '2026-02-30T00:00:00Z' })).toThrow(/pricedAt/);
    expect(() => generate(cart(), [], customerContext(['2026-03-01']))).toThrow(/completed visit/);
    expect(() => generate(cart(), [{ ...fixed, eligibility: { nthVisitInMonth: 0 } }], context))
      .toThrow(/nthVisitInMonth/);
    const malformed = JSON.parse('{"nthVisitInMoth":2}');
    expect(() => generate(cart(), [{ ...fixed, eligibility: malformed }], context))
      .toThrow(/Unknown eligibility condition/);
  });

  it('returns identical output after input reordering and JSON round-tripping', () => {
    const source = cart(line('b', 'shirt', 2_000, 2), line('a', 'cap', 1_000, 2));
    const rules = [bundle, freeCap, threshold, fixed, { ...fixed, id: 'none', selector: product('missing') }];
    const frozen = Object.freeze({ lines: Object.freeze(source.lines.map((item) => Object.freeze(item))) });
    expect(generate(frozen, JSON.parse(JSON.stringify(rules)), context)).toEqual(generate(
      cart(...[...source.lines].reverse()),
      [...rules].reverse().map((rule) => rule.type === 'bundle'
        ? { ...rule, items: [...rule.items].reverse() } : rule),
      context,
    ));
  });
});

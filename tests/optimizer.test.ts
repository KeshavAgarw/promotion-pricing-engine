import { describe, expect, it } from 'vitest';
import { generatePromotionCandidates } from '../src/engine/candidate-generator.js';
import { expandCart } from '../src/engine/cart.js';
import { optimizePromotions, SearchBudgetExceededError } from '../src/engine/optimizer.js';
import { priceCart } from '../src/engine/price-cart.js';
import type { Cart, CartUnit } from '../src/types/cart.js';
import type { PromotionCandidate, PromotionRule } from '../src/types/promotion.js';

const context = { pricedAt: '2026-03-15T12:00:00Z' };
const customer = { ...context, customer: { customerId: 'c', completedVisits: [], redemptions: [] } };
const product = (productId: string) => ({ kind: 'product' as const, productId });
const category = { kind: 'category' as const, category: 'clothing' };
const metadata = { priority: 0, stackable: true };
const fixed = (id: string, amountMinor: number, productId = id) =>
  ({ ...metadata, id, type: 'fixed' as const, selector: product(productId), amountMinor });
const freeCap = (id: string, buy: string, quantity = 1) => ({
  ...metadata, id, type: 'buyXGetY' as const,
  buy: { selector: product(buy), quantity },
  reward: { selector: product('cap'), quantity: 1 },
});
const bundle = (id: string, bundlePriceMinor: number, ...products: string[]) => ({
  ...metadata, id, type: 'bundle' as const, bundlePriceMinor,
  items: products.map((name) => ({ selector: product(name), quantity: 1 })),
});
function cart(...entries: [string, number, number?][]): Cart {
  return { lines: entries.map(([id, unitPriceMinor, quantity = 1]) =>
    ({ id, productId: id.startsWith('cap') ? 'cap' : id, category: 'clothing', unitPriceMinor, quantity })) };
}

function candidate(id: string, savingsMinor: number, consumedUnitIds: readonly string[],
  overrides: Partial<PromotionCandidate> = {}): PromotionCandidate {
  return { ...metadata, id, ruleId: id, savingsMinor, consumedUnitIds, rewardUnitIds: [],
    scope: 'unit', ruleType: 'bundle', maxApplicationsPerQuote: null, ...overrides };
}

const difference = (a: string, b: string) => a === b ? 0 : a < b ? -1 : 1;

// Independent subset evaluator. Check constraints pairwise and reconstruct the
// price from scratch without using the production search, bound, or state.
function evaluate(units: readonly CartUnit[], selection: PromotionCandidate[]) {
  const single = (p: PromotionCandidate) => ['fixed', 'percentage'].includes(p.ruleType);
  for (const [index, a] of selection.entries()) {
    for (const b of selection.slice(index + 1)) {
      if (a.ruleId === b.ruleId) {
        if (a.maxApplicationsPerQuote || b.maxApplicationsPerQuote) return;
      } else if (!a.stackable || !b.stackable || (a.exclusivityGroup && a.exclusivityGroup === b.exclusivityGroup)) {
        return;
      }
      const overlap = a.consumedUnitIds.filter((id) => b.consumedUnitIds.includes(id));
      if (overlap.length && !(single(a) && single(b) && a.stackable && b.stackable)) return;
    }
  }
  const reserved = selection.flatMap((p) => p.consumedUnitIds);
  if (selection.some((p) => p.requiredReservedUnitIds?.some((id) => !reserved.includes(id)))) return;

  const orderedForPricing = selection.slice().sort((a, b) =>
    (a.scope === b.scope ? 0 : a.scope === 'unit' ? -1 : 1)
    || b.savingsMinor - a.savingsMinor || b.priority - a.priority
    || difference(a.ruleId, b.ruleId) || difference(a.id, b.id),
  );
  const perUnit = new Map(units.map((unit) => [unit.id, unit.unitPriceMinor]));
  let remaining = units.reduce((total, unit) => total + unit.unitPriceMinor, 0);
  for (const offer of orderedForPricing) {
    let saving = offer.savingsMinor;
    if (single(offer)) {
      const id = offer.consumedUnitIds[0];
      const prior = perUnit.get(id)!;
      saving = Math.min(saving, prior);
      perUnit.set(id, prior - saving);
    } else if (offer.scope === 'order') {
      saving = Math.min(saving, remaining);
    }
    if (saving <= 0) return;
    remaining -= saving;
  }
  const ordered = selection.slice().sort((a, b) =>
    b.priority - a.priority || difference(a.ruleId, b.ruleId) || difference(a.id, b.id));
  return { remaining, ordered };
}

function bruteForce(units: readonly CartUnit[], candidates: PromotionCandidate[]) {
  let best = evaluate(units, [])!;
  const prefer = (left: typeof best, right: typeof best) => {
    if (left.remaining !== right.remaining) return left.remaining < right.remaining;
    const mismatched = left.ordered.findIndex((offer, i) =>
      i < right.ordered.length && offer.priority !== right.ordered[i].priority);
    if (mismatched >= 0) return left.ordered[mismatched].priority > right.ordered[mismatched].priority;
    if (left.ordered.length !== right.ordered.length) return left.ordered.length < right.ordered.length;
    const different = left.ordered.findIndex((offer, i) => offer.id !== right.ordered[i].id);
    if (different < 0) return false;
    const a = left.ordered[different];
    const b = right.ordered[different];
    return a.ruleId === b.ruleId ? a.id < b.id : a.ruleId < b.ruleId;
  };
  for (let mask = 1; mask < 2 ** candidates.length; mask++) {
    const trial = evaluate(units, candidates.filter((_, i) => (mask & (1 << i)) !== 0));
    if (trial && prefer(trial, best)) best = trial;
  }
  return best;
}

describe('exact pricing', () => {
  const shirts = cart(['shirt', 2_000, 2], ['cap', 1_000]);
  const shirtRules: PromotionRule[] = [freeCap('free', 'shirt', 2),
    { ...metadata, id: 'shirt40', type: 'percentage', selector: product('shirt'), basisPoints: 4_000 }];

  it('prices the assignment cart at $34 and exposes selected and rejected applications', () => {
    const result = priceCart(shirts, [...shirtRules, fixed('missing', 100)], context);
    expect(result).toMatchObject({
      originalSubtotalMinor: 5_000, totalDiscountMinor: 1_600, finalTotalMinor: 3_400,
      applications: [{ ruleId: 'shirt40', appliedSavingsMinor: 800 }, { ruleId: 'shirt40', appliedSavingsMinor: 800 }],
      affectedUnitIds: ['["shirt",0]', '["shirt",1]'],
      rejections: [{ ruleId: 'free', reason: 'unit_conflict' },
        { ruleId: 'missing', reason: 'not_eligible', detail: 'no_matching_units' }],
    });
  });

  it('combines independent offers and prevents a non-stackable rule mixing with other rules', () => {
    const source = cart(['a', 100], ['b', 100]);
    expect(priceCart(source, [fixed('a', 50), fixed('b', 70)], context).totalDiscountMinor).toBe(120);
    const blocked = priceCart(source, [{ ...fixed('a', 85), stackable: false }, fixed('b', 70)], context);
    expect(blocked.totalDiscountMinor).toBe(85);
    expect(blocked.rejections[0].reason).toBe('non_stackable_with');
  });

  it('stacks simple discounts on a unit and caps applied savings at the unit price', () => {
    const source = cart(['a', 100]);
    expect(priceCart(source, [fixed('first', 55, 'a'), fixed('second', 30, 'a')], context).finalTotalMinor).toBe(15);
    const result = priceCart(source, [fixed('first', 70, 'a'), fixed('second', 60, 'a')], context);
    expect(result.finalTotalMinor).toBe(0);
    expect(result.applications.map((p) => p.appliedSavingsMinor)).toEqual([70, 30]);
  });

  it('allows a rule to repeat inside its group while excluding a different group member', () => {
    const result = priceCart(cart(['a', 100, 2], ['b', 100]), [
      { ...fixed('a', 60), stackable: false, exclusivityGroup: 'sale' },
      { ...fixed('b', 100), exclusivityGroup: 'sale' },
    ], context);
    expect(result.applications.map((p) => p.ruleId)).toEqual(['a', 'a']);
    expect(result.rejections[0].reason).toBe('exclusive_with');
  });

  it('applies a cooldown-restricted rule only once', () => {
    const result = priceCart(cart(['a', 100], ['b', 200]), [
      { ...metadata, id: 'one', type: 'percentage', selector: category, basisPoints: 5_000,
        eligibility: { oncePer30Days: true } },
    ], customer);
    expect(result.totalDiscountMinor).toBe(100);
    expect(result.rejections[0].reason).toBe('customer_limit');
  });

  it('breaks equal-price ties using priority, rule ID, and candidate ID', () => {
    const source = cart(['a', 100, 2]);
    const limit = { eligibility: { oncePer30Days: true }, exclusivityGroup: 'sale' };
    const result = priceCart(source, [
      { ...fixed('aa', 75, 'a'), ...limit, priority: 0 },
      { ...fixed('bc', 75, 'a'), ...limit, priority: 10 },
      { ...fixed('bb', 75, 'a'), ...limit, priority: 10 },
    ], customer);
    expect(result.applications[0]).toMatchObject({ ruleId: 'bb', consumedUnitIds: ['["a",0]'] });
    expect(result.rejections.every((r) => r.reason === 'tie_break')).toBe(true);
  });

  it('handles empty carts and carts with no applicable promotions', () => {
    expect(priceCart(cart(), [fixed('a', 10)], context).finalTotalMinor).toBe(0);
    expect(priceCart(cart(['a', 100]), [], context)).toMatchObject({
      finalTotalMinor: 100, applications: [], rejections: [],
    });
  });

  it('selects the best combination across overlapping bundles', () => {
    const result = priceCart(cart(['a', 100], ['b', 100], ['c', 100], ['d', 100]), [
      bundle('ab', 40, 'a', 'b'), bundle('ac', 100, 'a', 'c'), bundle('bd', 100, 'b', 'd'),
    ], context);
    expect(result.applications.map((p) => p.ruleId)).toEqual(['ac', 'bd']);
    expect(result.totalDiscountMinor).toBe(200);
  });

  it('finds both disjoint applications of a repeatable bundle rule', () => {
    const result = priceCart(cart(['a', 100, 2], ['b', 150, 2]), [
      bundle('set', 150, 'a', 'b'),
    ], context);
    expect(result.totalDiscountMinor).toBe(200);
    expect(result.applications.map((p) => p.ruleId)).toEqual(['set', 'set']);
    expect(result.affectedUnitIds).toHaveLength(4);
  });

  it('retains more expensive Buy X Get Y rewards when other offers reserve the cheaper ones', () => {
    const source = cart(['shirt', 400, 2], ['cap-a', 100], ['cap-b', 250]);
    const rules = [freeCap('free', 'shirt'), fixed('cap-item', 80, 'cap')];
    const { candidates } = generatePromotionCandidates(source, rules, context);
    expect(candidates).toContainEqual(expect.objectContaining({
      ruleId: 'free', rewardUnitIds: ['["cap-b",0]'], requiredReservedUnitIds: ['["cap-a",0]'],
    }));
    const result = priceCart(source, rules, context);
    expect(result.totalDiscountMinor).toBe(350);
    expect(result.applications.map((p) => p.rewardUnitIds)).toEqual([['["cap-a",0]'], ['["cap-b",0]']]);
  });

  it('permits a different Buy X Get Y rule to reserve the cheaper reward', () => {
    const source = cart(['shirt', 400], ['shoes', 500], ['cap-a', 100], ['cap-b', 250]);
    const result = priceCart(source, [freeCap('a', 'shirt'), freeCap('b', 'shoes')], context);
    expect(result.totalDiscountMinor).toBe(350);
    expect(result.applications).toHaveLength(2);
  });

  it('cannot select a higher-priced reward without its cheaper unit reservation', () => {
    const source = cart(['shirt', 400], ['cap-a', 100], ['cap-b', 250]);
    const result = priceCart(source, [freeCap('free', 'shirt'),
      { ...fixed('cap-item', 20, 'cap'), stackable: false }], context);
    expect(result.totalDiscountMinor).toBe(100);
    expect(result.applications[0].rewardUnitIds).toEqual(['["cap-a",0]']);
  });

  it('caps stackable order benefits at the remaining subtotal after item discounts', () => {
    const order = (id: string, amountMinor: number): PromotionRule => ({
      ...metadata, id, type: 'spendThreshold', thresholdMinor: 100, discount: { type: 'fixed', amountMinor },
    });
    const result = priceCart(cart(['a', 100], ['b', 50]), [
      fixed('item', 100, 'a'), order('order', 80), order('other-order', 20),
    ], context);
    expect(result.totalDiscountMinor).toBe(150);
    expect(result.applications.map((p) => p.appliedSavingsMinor)).toEqual([100, 50]);
    expect(result.affectedUnitIds).toEqual(['["a",0]', '["b",0]']);
  });

  it('produces identical results and traces over 1,000 runs and shuffled rule orders', () => {
    const rules = [...shirtRules, fixed('not-there', 100), fixed('cap', 50)];
    const expected = priceCart(shirts, rules, context);
    for (let i = 0; i < 1_000; i++) {
      const shuffled = [rules[i % 4], rules[(i + 3) % 4], rules[(i + 1) % 4], rules[(i + 2) % 4]];
      expect(priceCart(shirts, shuffled, context)).toEqual(expected);
    }
  });

  it('throws a typed error with failure diagnostics when the search budget runs out', () => {
    expect(() => priceCart(shirts, shirtRules, context, { maxNodes: 1 })).toThrow(SearchBudgetExceededError);
    try {
      priceCart(shirts, shirtRules, context, { maxNodes: 1 });
    } catch (error) {
      expect(error).toMatchObject({ diagnostics: { candidateCount: 3, nodesExplored: 1, optimumProven: false } });
    }
  });
});

describe('independent optimiser checks', () => {
  const units = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) =>
    ({ id, lineId: id, productId: id, category: 'all', unitPriceMinor: 100 }));
  const p = candidate;
  const order = (id: string, savings: number, overrides: Partial<PromotionCandidate> = {}) =>
    p(id, savings, [], { scope: 'order', ruleType: 'spendThreshold', maxApplicationsPerQuote: 1, ...overrides });
  const single = (id: string, savings: number, unit: string, overrides: Partial<PromotionCandidate> = {}) =>
    p(id, savings, [unit], { ruleType: 'fixed', ...overrides });
  const group = { exclusivityGroup: 'g' };
  const restricted = { ruleId: 'limit', maxApplicationsPerQuote: 1 as const };
  const cases: [string, PromotionCandidate[]][] = [
    ['one large bundle versus two smaller bundles', [p('x', 100, ['a', 'b']), p('y', 65, ['a', 'c']), p('z', 65, ['b', 'd'])]],
    ['large bundle versus three item discounts', [p('x', 120, ['a', 'b', 'c']), single('a', 45, 'a'), single('b', 45, 'b'), single('c', 45, 'c')]],
    ['non-stackable order offer versus disjoint item discounts', [order('x', 100, { stackable: false }), single('a', 60, 'a'), single('b', 60, 'b')]],
    ['exclusive offers versus repeatable group member', [p('x', 100, ['a', 'b'], group), single('a', 60, 'c', { ...group, ruleId: 'other' }), single('b', 60, 'd', { ...group, ruleId: 'other' })]],
    ['customer limit and structural unit conflict', [p('x', 100, ['a', 'b'], restricted), p('y', 65, ['c', 'd'], restricted), single('z', 60, 'a')]],
    ['overlap plus per-unit price cap', [single('x', 85, 'a'), p('y', 75, ['a', 'b']), p('z', 74, ['c', 'd']), single('t', 80, 'e'), p('w', 84, ['e', 'f']), single('v', 75, 'f')]],
    ['reward reserved by another offer', [p('x', 100, ['a', 'b'], { requiredReservedUnitIds: ['c'] }), single('y', 70, 'c'), single('z', 40, 'b')]],
    ['non-stackable repeated rule wins as a set', [single('x', 85, 'a'), single('y', 60, 'b', { ruleId: 'repeat', stackable: false }), single('z', 60, 'c', { ruleId: 'repeat', stackable: false })]],
  ];

  it.each(cases)('beats nominal-savings greedy selection for %s', (_, candidates) => {
    const greedy: PromotionCandidate[] = [];
    for (const offer of candidates.slice().sort((a, b) => b.savingsMinor - a.savingsMinor)) {
      if (evaluate(units, [...greedy, offer])) greedy.push(offer);
    }
    const reference = bruteForce(units, candidates);
    const actual = optimizePromotions(units, candidates);
    expect(600 - actual.totalSavingsMinor).toBe(reference.remaining);
    expect(reference.remaining).toBeLessThan(evaluate(units, greedy)!.remaining);
  });

  it('proves the optimum of overlapping pairs within a tight search budget', () => {
    const ring = Array.from({ length: 12 }, (_, index) => ({
      id: String(index), lineId: String(index), productId: String(index), category: 'all', unitPriceMinor: 100,
    }));
    const offers = ring.flatMap((unit, index) => [1, 2].map((distance) =>
      p(`pair-${index}-${distance}`, distance === 1 ? 81 : 79,
        [unit.id, ring[(index + distance) % ring.length].id])));
    const result = optimizePromotions(ring, offers, { maxNodes: 200 });
    expect(result.totalSavingsMinor).toBe(6 * 81);
    expect(result.diagnostics).toMatchObject({ optimumProven: true });
    expect(result.diagnostics.branchesPruned).toBeGreaterThan(0);
  });

  it('retains equal pair bounds for priority ties and handles unsafe endpoint sums', () => {
    const max = Number.MAX_SAFE_INTEGER;
    const pool = units.slice(0, 3).map((unit, index) => ({
      ...unit, unitPriceMinor: index === 0 ? max - 2 : 1,
    }));
    const offers = [
      p('first', max - 1, ['a', 'b']),
      p('preferred', max - 1, ['a', 'c'], { priority: 8 }),
      p('small', 1, ['b', 'c']),
    ];
    const result = optimizePromotions(pool, offers);
    expect(result.totalSavingsMinor).toBe(max - 1);
    expect(result.applications.map(({ candidate }) => candidate.id)).toEqual(['preferred']);
    expect(result.rejections).toContainEqual(expect.objectContaining({
      candidate: offers[0], reason: 'tie_break',
    }));
  });

  it('visits an equal-price pair combination whose priority wins after the incumbent', () => {
    const offers = [
      p('first-heavy', 90, ['a', 'b']), p('first-light', 40, ['c', 'd']),
      p('priority', 70, ['a', 'c'], { priority: 2 }), p('second-light', 60, ['b', 'd']),
    ];
    const result = optimizePromotions(units, offers);
    expect(result.totalSavingsMinor).toBe(130);
    expect(result.applications.map(({ candidate }) => candidate.id)).toEqual(['priority', 'second-light']);
    expect(result.rejections.map(({ reason }) => reason)).toEqual(['tie_break', 'tie_break']);
  });

  it('matches exhaustive subset search on 2,100 reproducible random carts and candidate sets', () => {
    let seed = 0x7265f00d;
    const random = (limit: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor(seed / 2 ** 32 * limit);
    };
    for (let run = 0; run < 2_100; run++) {
      const pool = units.slice(0, 2 + random(5)).map((unit) => ({ ...unit, unitPriceMinor: 30 + random(71) }));
      const offers: PromotionCandidate[] = [];
      // Exercise both the specialised pair bound and the general mixed search.
      const onlyPairs = run % 4 === 0;
      for (let i = 0, count = 1 + random(9); i < count; i++) {
        const id = String(i);
        const unit = pool[random(pool.length)];
        const type = onlyPairs ? 1 : random(4);
        const repeat = random(4) === 0;
        const flags = { priority: random(5) - 2,
          stackable: repeat || random(4) !== 0,
          ...(repeat ? { ruleId: 'repeat', maxApplicationsPerQuote: 1 as const, customerLimited: true as const } : {}),
          ...(!repeat && random(3) === 0 ? group : {}) };
        if (type === 0) offers.push(order(id, 1 + random(200), flags));
        else if (type === 1) {
          const next = pool[(pool.indexOf(unit) + 1) % pool.length];
          const blocker = pool[(pool.indexOf(unit) + 2) % pool.length];
          const conditionalReward = pool.length > 2 && random(3) === 0;
          const savingsLimit = conditionalReward ? next.unitPriceMinor : unit.unitPriceMinor + next.unitPriceMinor;
          offers.push(p(id, 1 + random(savingsLimit), [unit.id, next.id], {
            ...flags,
            ...(conditionalReward ? {
              ruleType: 'buyXGetY', rewardUnitIds: [next.id], requiredReservedUnitIds: [blocker.id],
            } : {}),
          }));
        } else offers.push(single(id, 1 + random(unit.unitPriceMinor), unit.id, flags));
      }
      const expected = bruteForce(pool, offers);
      const actual = optimizePromotions(pool, offers);
      expect(pool.reduce((total, unit) => total + unit.unitPriceMinor, 0) - actual.totalSavingsMinor,
        `random case ${run}`).toBe(expected.remaining);
      expect(actual.applications.map((p) => p.candidate.id), `random case ${run}`)
        .toEqual(expected.ordered.map((p) => p.id));
    }
  });
});

import type { Cart, CartUnit } from '../types/cart.js';
import type { PricingContext } from '../types/pricing.js';
import type {
  PromotionCandidate, PromotionRule, RejectionReason, RuleRejection, UnitRequirement,
} from '../types/promotion.js';
import { compareIds, expandCart, subtotal } from './cart.js';
import { discountSavings } from './money.js';
import { customerRejection, matchingUnits } from './rule-matcher.js';
import { validatePricingContext, validatePromotionRules } from './validation.js';

export const MAX_GENERATION_STEPS = 100_000;

export class GenerationBudgetExceededError extends RangeError {
  constructor() {
    super(`Promotion candidate generation exceeds ${MAX_GENERATION_STEPS} steps`);
    this.name = 'GenerationBudgetExceededError';
  }
}

type CountStep = () => void;
type Emit = (
  savings: number, consumed?: readonly CartUnit[], rewards?: readonly CartUnit[],
  requiredReserved?: readonly CartUnit[],
) => void;

function* combinations<T>(
  options: readonly T[], count: number, step: CountStep, start = 0,
): Generator<T[]> {
  step();
  if (count === 0) {
    yield [];
    return;
  }

  for (let index = start; index <= options.length - count; index++) {
    for (const rest of combinations(options, count - 1, step, index + 1)) {
      yield [options[index], ...rest];
    }
  }
}

function buyXGetY(
  rule: Extract<PromotionRule, { type: 'buyXGetY' }>,
  units: readonly CartUnit[], emit: Emit, step: CountStep,
): boolean {
  const buy = matchingUnits(units, rule.buy.selector);
  const rewards = matchingUnits(units, rule.reward.selector)
    .sort((a, b) => a.unitPriceMinor - b.unitPriceMinor || compareIds(a.id, b.id));
  if (buy.length < rule.buy.quantity || rewards.length < rule.reward.quantity
    || new Set([...buy, ...rewards]).size < rule.buy.quantity + rule.reward.quantity) {
    return false;
  }
  const buyMatches = new Set(buy);
  const rewardMatches = new Set(rewards);
  let possible = false;

  for (const qualifying of combinations(buy, rule.buy.quantity, step)) {
    const qualifyingIds = new Set(qualifying.map((unit) => unit.id));
    const available = rewards.filter((unit) => !qualifyingIds.has(unit.id));
    if (available.length < rule.reward.quantity) continue;

    possible = true;
    // When both roles can be swapped, the cheaper unit should be the reward.
    const cheapestSwappableQualifier = qualifying.reduce((price, unit) =>
      rewardMatches.has(unit) ? Math.min(price, unit.unitPriceMinor) : price, Infinity);
    for (const free of combinations(available, rule.reward.quantity, step)) {
      if (free.some((unit) => buyMatches.has(unit) && unit.unitPriceMinor > cheapestSwappableQualifier)) {
        continue;
      }
      const cutoff = free[free.length - 1].unitPriceMinor;
      const reserved = available.filter((unit) => unit.unitPriceMinor < cutoff && !free.includes(unit));
      emit(subtotal(free), [...qualifying, ...free], free, reserved);
    }
  }
  return possible;
}

function bundle(
  rule: Extract<PromotionRule, { type: 'bundle' }>,
  units: readonly CartUnit[], emit: Emit, step: CountStep,
): boolean {
  // Identical requirements can be combined without changing which units a bundle can consume.
  const requirements = new Map<string, UnitRequirement>();
  for (const { selector, quantity } of rule.items) {
    const key = selector.kind === 'product'
      ? JSON.stringify(['product', selector.productId])
      : JSON.stringify(['category', selector.category]);
    requirements.set(key, { selector, quantity: quantity + (requirements.get(key)?.quantity ?? 0) });
  }
  const groups = [...requirements.entries()]
    .sort(([a], [b]) => compareIds(a, b))
    .map(([, { selector, quantity }]) => ({
      options: matchingUnits(units, selector), quantity,
    }));
  if (groups.some(({ options, quantity }) => options.length < quantity)
    || new Set(groups.flatMap(({ options }) => options)).size
      < groups.reduce((total, { quantity }) => total + quantity, 0)) {
    return false;
  }

  let possible = false;
  const used = new Set<CartUnit>();

  function visit(index: number): void {
    step();
    if (index === groups.length) {
      possible = true;
      const consumed = [...used];
      emit(subtotal(consumed) - rule.bundlePriceMinor, consumed);
      return;
    }

    const { options, quantity } = groups[index];
    const available = options.filter((unit) => !used.has(unit));
    for (const selection of combinations(available, quantity, step)) {
      selection.forEach((unit) => used.add(unit));
      visit(index + 1);
      selection.forEach((unit) => used.delete(unit));
    }
  }

  visit(0);
  return possible;
}

function generateForRule(
  rule: PromotionRule, units: readonly CartUnit[], cartSubtotal: number, emit: Emit, step: CountStep,
): RejectionReason | undefined {
  switch (rule.type) {
    case 'percentage':
    case 'fixed': {
      const matches = matchingUnits(units, rule.selector);
      if (matches.length === 0) return 'no_matching_units';
      for (const unit of matches) {
        step();
        emit(discountSavings(unit.unitPriceMinor, rule), [unit]);
      }
      return;
    }
    case 'spendThreshold':
      if (cartSubtotal < rule.thresholdMinor) return 'threshold_not_met';
      emit(discountSavings(cartSubtotal, rule.discount));
      return;
    case 'buyXGetY':
      return buyXGetY(rule, units, emit, step) ? undefined : 'insufficient_units';
    case 'bundle':
      return bundle(rule, units, emit, step) ? undefined : 'insufficient_units';
  }
}

export function generatePromotionCandidates(
  cart: Cart, rules: readonly PromotionRule[], context: PricingContext,
  skippedRejections: readonly RuleRejection[] = [],
): { candidates: PromotionCandidate[]; rejections: RuleRejection[] } {
  const units = expandCart(cart);
  validatePromotionRules(rules);
  validatePricingContext(context);

  const cartSubtotal = subtotal(units);
  const candidates = new Map<string, PromotionCandidate>();
  const rejections: RuleRejection[] = [...skippedRejections];
  // An indexed-out rule still costs its original rule-visit step.
  let steps = skippedRejections.length;
  if (steps > MAX_GENERATION_STEPS) throw new GenerationBudgetExceededError();
  const step = () => {
    if (++steps > MAX_GENERATION_STEPS) {
      throw new GenerationBudgetExceededError();
    }
  };

  for (const rule of [...rules].sort((a, b) => compareIds(a.id, b.id))) {
    step();
    const previousCount = candidates.size;
    const reason = customerRejection(rule, context) ?? generateForRule(
      rule, units, cartSubtotal, (savingsMinor, consumed = [], rewards = [], requiredReserved = []) => {
        if (savingsMinor <= 0) return;

        const consumedUnitIds = consumed.map((unit) => unit.id).sort(compareIds);
        const rewardUnitIds = rewards.map((unit) => unit.id).sort(compareIds);
        const id = JSON.stringify([rule.id, consumedUnitIds, rewardUnitIds]);
        candidates.set(id, {
          id,
          ruleId: rule.id,
          ruleType: rule.type,
          priority: rule.priority,
          stackable: rule.stackable,
          ...(rule.exclusivityGroup === undefined ? {} : { exclusivityGroup: rule.exclusivityGroup }),
          scope: rule.type === 'spendThreshold' ? 'order' : 'unit',
          maxApplicationsPerQuote: rule.type === 'spendThreshold' || rule.eligibility?.oncePer30Days ? 1 : null,
          ...(rule.eligibility?.oncePer30Days ? { customerLimited: true } : {}),
          savingsMinor,
          consumedUnitIds,
          rewardUnitIds,
          ...(requiredReserved.length === 0 ? {} : {
            requiredReservedUnitIds: requiredReserved.map((unit) => unit.id).sort(compareIds),
          }),
        });
      }, step,
    );
    if (reason !== undefined || candidates.size === previousCount) {
      rejections.push({ ruleId: rule.id, reason: reason ?? 'no_savings' });
    }
  }

  // A conditional reward needs a disjoint application to reserve each cheaper unit.
  // This is only a necessary check. The optimiser checks the entire combination.
  const byUnit = new Map<string, PromotionCandidate[]>();
  for (const candidate of candidates.values()) {
    for (const id of candidate.consumedUnitIds) {
      const matches = byUnit.get(id) ?? [];
      matches.push(candidate);
      byUnit.set(id, matches);
    }
  }
  const viable = [...candidates.values()].filter((candidate) =>
    candidate.requiredReservedUnitIds?.every((id) => byUnit.get(id)?.some((other) => {
      step();
      return other.consumedUnitIds.every((unitId) => !candidate.consumedUnitIds.includes(unitId));
    })) ?? true,
  );
  const viableRules = new Set(viable.map(({ ruleId }) => ruleId));
  const rejectedRules = new Set(rejections.map(({ ruleId }) => ruleId));
  for (const { id } of rules) {
    if (!viableRules.has(id) && !rejectedRules.has(id)) {
      rejections.push({ ruleId: id, reason: 'no_savings' });
    }
  }

  return {
    candidates: viable.sort((a, b) => compareIds(a.ruleId, b.ruleId) || compareIds(a.id, b.id)),
    rejections: rejections.sort((a, b) => compareIds(a.ruleId, b.ruleId)),
  };
}

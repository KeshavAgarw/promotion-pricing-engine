import type { Cart, CartUnit } from '../../src/types/cart.js';
import type { PricingContext } from '../../src/types/pricing.js';
import type { Discount, PromotionCandidate, PromotionRule, UnitSelector } from '../../src/types/promotion.js';

export const cooldownMs = 30 * 86_400_000;
export const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);
export const unitId = (lineId: string, index = 0) => JSON.stringify([lineId, index]);

export function originalUnits(cart: Cart): CartUnit[] {
  return cart.lines.flatMap((line) => Array.from({ length: line.quantity }, (_, index) => ({
    id: unitId(line.id, index), lineId: line.id, productId: line.productId,
    category: line.category, unitPriceMinor: line.unitPriceMinor,
  })));
}

export function eligible(rule: PromotionRule, { pricedAt, customer }: PricingContext): boolean {
  const nth = rule.eligibility?.nthVisitInMonth;
  const limited = rule.eligibility?.oncePer30Days;
  if (nth === undefined && !limited) return true;
  if (!customer) return false;
  const priceTime = Date.parse(pricedAt);
  const monthStart = Date.parse(`${pricedAt.slice(0, 7)}-01T00:00:00Z`);
  const visits = customer.completedVisits.map(Date.parse).filter((at) => at >= monthStart && at < priceTime);
  if (nth !== undefined && visits.length + 1 !== nth) return false;
  return !limited || !customer.redemptions.some(({ ruleId, redeemedAt }) => {
    const at = Date.parse(redeemedAt);
    return ruleId === rule.id && at <= priceTime && at > priceTime - cooldownMs;
  });
}

const matches = (unit: CartUnit, selector: UnitSelector) => selector.kind === 'product'
  ? unit.productId === selector.productId : unit.category === selector.category;
const unitSum = (units: readonly CartUnit[]) => sum(units.map(({ unitPriceMinor }) => unitPriceMinor));
const amount = (discount: Discount, price: number) => discount.type === 'fixed'
  ? Math.min(discount.amountMinor, price)
  : Number(BigInt(discount.basisPoints) * BigInt(price) / 10_000n);

function bundleMatches(
  rule: Extract<PromotionRule, { type: 'bundle' }>, consumed: readonly CartUnit[],
): boolean {
  const slots = rule.items.flatMap(({ selector, quantity }) => Array.from({ length: quantity }, () => selector));
  if (slots.length !== consumed.length) return false;
  // Find a one-to-one assignment by augmenting paths in a bipartite graph.
  const assignments = new Map<string, number>();
  function assign(index: number, seen: Set<string>): boolean {
    for (const unit of consumed) {
      if (!matches(unit, slots[index]) || seen.has(unit.id)) continue;
      seen.add(unit.id);
      const previous = assignments.get(unit.id);
      if (previous === undefined || assign(previous, seen)) {
        assignments.set(unit.id, index);
        return true;
      }
    }
    return false;
  }
  return slots.every((_, index) => assign(index, new Set()));
}

/** Check one claimed application directly against its original rule and units. */
export function describeCandidate(
  rule: PromotionRule, units: readonly CartUnit[], consumed: readonly CartUnit[], rewards: readonly CartUnit[] = [],
): PromotionCandidate | undefined {
  if (rule.type !== 'buyXGetY' && rewards.length > 0) return;
  const consumedIds = new Set(consumed.map(({ id }) => id));
  const rewardIds = new Set(rewards.map(({ id }) => id));
  if (consumedIds.size !== consumed.length || rewardIds.size !== rewards.length
    || rewards.some(({ id }) => !consumedIds.has(id))) return;
  let savingsMinor = 0;
  let requiredReservedUnitIds: string[] = [];
  switch (rule.type) {
    case 'fixed':
    case 'percentage':
      if (consumed.length !== 1 || !matches(consumed[0], rule.selector)) return;
      savingsMinor = amount(rule, consumed[0].unitPriceMinor);
      break;
    case 'spendThreshold': {
      const subtotal = unitSum(units);
      if (consumed.length || subtotal < rule.thresholdMinor) return;
      savingsMinor = amount(rule.discount, subtotal);
      break;
    }
    case 'bundle':
      if (!bundleMatches(rule, consumed)) return;
      savingsMinor = unitSum(consumed) - rule.bundlePriceMinor;
      break;
    case 'buyXGetY': {
      const buy = consumed.filter(({ id }) => !rewardIds.has(id));
      if (buy.length !== rule.buy.quantity || rewards.length !== rule.reward.quantity
        || buy.some((unit) => !matches(unit, rule.buy.selector))
        || rewards.some((unit) => !matches(unit, rule.reward.selector))) return;
      if (buy.some((qualifier) => matches(qualifier, rule.reward.selector) && rewards.some((reward) =>
        matches(reward, rule.buy.selector) && reward.unitPriceMinor > qualifier.unitPriceMinor))) return;
      const cutoff = Math.max(...rewards.map(({ unitPriceMinor }) => unitPriceMinor));
      requiredReservedUnitIds = units.filter((unit) => !consumedIds.has(unit.id) && unit.unitPriceMinor < cutoff
        && matches(unit, rule.reward.selector)).map(({ id }) => id).sort();
      savingsMinor = unitSum(rewards);
      break;
    }
  }
  if (savingsMinor <= 0) return;
  const consumedUnitIds = [...consumedIds].sort();
  const rewardUnitIds = [...rewardIds].sort();
  return {
    id: JSON.stringify([rule.id, consumedUnitIds, rewardUnitIds]), ruleId: rule.id, ruleType: rule.type,
    priority: rule.priority, stackable: rule.stackable,
    ...(rule.exclusivityGroup === undefined ? {} : { exclusivityGroup: rule.exclusivityGroup }),
    scope: rule.type === 'spendThreshold' ? 'order' : 'unit',
    maxApplicationsPerQuote: rule.type === 'spendThreshold' || rule.eligibility?.oncePer30Days ? 1 : null,
    ...(rule.eligibility?.oncePer30Days ? { customerLimited: true } as const : {}),
    savingsMinor, consumedUnitIds, rewardUnitIds,
    ...(requiredReservedUnitIds.length ? { requiredReservedUnitIds } : {}),
  };
}

export function enumerateSmall(cart: Cart, rules: readonly PromotionRule[], context: PricingContext) {
  const units = originalUnits(cart);
  if (units.length > 10) throw new RangeError('Reference enumeration is limited to ten units');
  const subsets = Array.from({ length: 2 ** units.length }, (_, mask) =>
    units.filter((_, index) => (mask & (1 << index)) !== 0));
  const candidates: PromotionCandidate[] = [];
  for (const rule of rules.filter((item) => eligible(item, context))) {
    for (const subset of subsets) {
      if (rule.type === 'buyXGetY' && subset.length !== rule.buy.quantity + rule.reward.quantity) continue;
      const rewardSets = rule.type === 'buyXGetY'
        ? subsets.filter((rewards) => rewards.length === rule.reward.quantity && rewards.every((unit) => subset.includes(unit)))
        : [[]];
      for (const rewards of rewardSets) {
        const candidate = describeCandidate(rule, units, subset, rewards);
        if (candidate) candidates.push(candidate);
      }
    }
  }
  return { units, candidates };
}

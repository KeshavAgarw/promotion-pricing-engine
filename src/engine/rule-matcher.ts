import type { CartUnit } from '../types/cart.js';
import type { PricingContext } from '../types/pricing.js';
import type { PromotionRule, RejectionReason, UnitSelector } from '../types/promotion.js';

const COOLDOWN_MS = 30 * 24 * 60 * 60 * 1_000;

export function matchingUnits(units: readonly CartUnit[], selector: UnitSelector): CartUnit[] {
  return units.filter((unit) => selector.kind === 'product'
    ? unit.productId === selector.productId
    : unit.category === selector.category);
}

/** Evaluate a validated rule against a validated pricing snapshot. */
export function customerRejection(
  rule: PromotionRule,
  { pricedAt, customer }: PricingContext,
): RejectionReason | undefined {
  const { nthVisitInMonth, oncePer30Days } = rule.eligibility ?? {};
  if (nthVisitInMonth === undefined && !oncePer30Days) {
    return;
  }
  if (!customer) {
    return 'customer_required';
  }

  const pricingTime = Date.parse(pricedAt);
  if (nthVisitInMonth !== undefined) {
    const month = pricedAt.slice(0, 7);
    const visits = customer.completedVisits.filter((visit) =>
      visit.startsWith(month) && Date.parse(visit) < pricingTime,
    );
    if (visits.length + 1 !== nthVisitInMonth) {
      return 'nth_visit_not_met';
    }
  }

  if (oncePer30Days && customer.redemptions.some(({ ruleId, redeemedAt }) => {
    const elapsed = pricingTime - Date.parse(redeemedAt);
    return ruleId === rule.id && elapsed >= 0 && elapsed < COOLDOWN_MS;
  })) {
    return 'cooldown_active';
  }
}

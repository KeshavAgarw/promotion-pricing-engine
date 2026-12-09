import type { CartUnit } from '../../src/types/cart.js';
import type { PromotionCandidate } from '../../src/types/promotion.js';

const difference = (a: string, b: string) => a === b ? 0 : a < b ? -1 : 1;

// Independent subset evaluator. Check constraints pairwise and reconstruct the
// price from scratch without using the production search, bound, or state.
export function evaluate(units: readonly CartUnit[], selection: PromotionCandidate[]) {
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
  const applied = new Map<string, number>();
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
    applied.set(offer.id, saving);
    remaining -= saving;
  }
  const ordered = selection.slice().sort((a, b) =>
    b.priority - a.priority || difference(a.ruleId, b.ruleId) || difference(a.id, b.id));
  return { remaining, ordered, applied };
}

export function bruteForce(units: readonly CartUnit[], candidates: PromotionCandidate[]) {
  if (candidates.length > 20) throw new RangeError("Reference solver is limited to twenty candidates");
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


/** Nominal-savings greedy baseline, with stable IDs breaking equal nominal gains. */
export function greedy(units: readonly CartUnit[], candidates: readonly PromotionCandidate[]) {
  const selected: PromotionCandidate[] = [];
  for (const candidate of [...candidates].sort((a, b) =>
    b.savingsMinor - a.savingsMinor || difference(a.ruleId, b.ruleId) || difference(a.id, b.id))) {
    if (evaluate(units, [...selected, candidate])) selected.push(candidate);
  }
  return evaluate(units, selected)!;
}

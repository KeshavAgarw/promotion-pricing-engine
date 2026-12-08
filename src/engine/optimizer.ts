import type { CartUnit } from '../types/cart.js';
import type { PromotionCandidate } from '../types/promotion.js';
import { compareIds, subtotal } from './cart.js';

export interface AppliedPromotion {
  readonly candidate: PromotionCandidate;
  readonly appliedSavingsMinor: number;
}

export type SelectionRejection = 'unit_conflict' | 'exclusive_with' | 'customer_limit'
  | 'application_limit' | 'non_stackable_with' | 'reward_not_cheapest' | 'worse_total' | 'tie_break';

export interface SearchDiagnostics {
  readonly candidateCount: number;
  readonly nodesExplored: number;
  readonly branchesPruned: number;
  readonly durationMs: number;
  readonly optimumProven: boolean;
}

export class SearchBudgetExceededError extends Error {
  constructor(readonly diagnostics: SearchDiagnostics) {
    super('Exact promotion optimisation exceeded the search node budget');
    this.name = 'SearchBudgetExceededError';
  }
}

interface UnitUse {
  readonly shareable: boolean;
  readonly savings: number;
}

function shareable(candidate: PromotionCandidate): boolean {
  return candidate.stackable && (candidate.ruleType === 'fixed' || candidate.ruleType === 'percentage');
}

function compareIdentity(a: PromotionCandidate, b: PromotionCandidate): number {
  return compareIds(a.ruleId, b.ruleId) || compareIds(a.id, b.id);
}

/** Apply unit discounts before order discounts, then highest nominal savings first. */
export function compareApplicationOrder(a: PromotionCandidate, b: PromotionCandidate): number {
  return Number(a.scope === 'order') - Number(b.scope === 'order')
    || b.savingsMinor - a.savingsMinor || b.priority - a.priority || compareIdentity(a, b);
}

function comparePriority(a: AppliedPromotion, b: AppliedPromotion): number {
  return b.candidate.priority - a.candidate.priority || compareIdentity(a.candidate, b.candidate);
}

function winsTie(challenger: readonly AppliedPromotion[], incumbent: readonly AppliedPromotion[]): boolean {
  for (let index = 0; index < Math.min(challenger.length, incumbent.length); index++) {
    const difference = challenger[index].candidate.priority - incumbent[index].candidate.priority;
    if (difference !== 0) return difference > 0;
  }
  if (challenger.length !== incumbent.length) return challenger.length < incumbent.length;
  for (let index = 0; index < challenger.length; index++) {
    const difference = compareIdentity(challenger[index].candidate, incumbent[index].candidate);
    if (difference !== 0) return difference < 0;
  }
  return false;
}

function conflict(
  candidate: PromotionCandidate, activeRules: ReadonlyMap<string, number>,
  groups: ReadonlyMap<string, string>, nonStackableRule: string | undefined,
  used: ReadonlyMap<string, UnitUse>,
): SelectionRejection | undefined {
  const { ruleId, exclusivityGroup: group } = candidate;
  if (candidate.maxApplicationsPerQuote === 1 && activeRules.has(ruleId)) {
    return candidate.scope === "order" && !candidate.customerLimited ? "application_limit" : "customer_limit";
  }
  if (group !== undefined && groups.has(group) && groups.get(group) !== ruleId) return 'exclusive_with';
  if ((nonStackableRule !== undefined && nonStackableRule !== ruleId)
    || (!candidate.stackable && activeRules.size > Number(activeRules.has(ruleId)))) {
    return 'non_stackable_with';
  }
  if (candidate.consumedUnitIds.some((id) => {
    const prior = used.get(id);
    return prior !== undefined && (!prior.shareable || !shareable(candidate));
  })) return 'unit_conflict';
}

/**
 * In a search made entirely of exclusive two-unit applications, each remaining
 * unit can contribute to at most one selected pair. Charge each selected pair
 * half its nominal savings at each endpoint and bound each endpoint separately.
 */
function buildPairSavingsBound(
  units: readonly CartUnit[], candidates: readonly PromotionCandidate[], used: ReadonlyMap<string, UnitUse>,
) {
  if (candidates.length === 0 || !candidates.every((candidate) =>
    (candidate.ruleType === 'bundle' || candidate.ruleType === 'buyXGetY')
    && candidate.scope === 'unit' && candidate.consumedUnitIds.length === 2)) return;

  const indices = new Map(units.map(({ id }, index) => [id, index]));
  const pairs = candidates.map(({ consumedUnitIds: [first, second], savingsMinor }) => ({
    a: indices.get(first)!, b: indices.get(second)!, savingsMinor,
  }));
  const maxima = new Float64Array(units.length);
  const occupied = new Uint8Array(units.length);
  return (start: number, remainingSubtotal: number): number => {
    maxima.fill(0);
    for (let index = 0; index < units.length; index++) {
      occupied[index] = Number(used.has(units[index].id));
    }
    for (let index = start; index < pairs.length; index++) {
      const { a, b, savingsMinor } = pairs[index];
      if (occupied[a] || occupied[b]) continue;
      maxima[a] = Math.max(maxima[a], savingsMinor);
      maxima[b] = Math.max(maxima[b], savingsMinor);
    }

    // Sum whole halves and odd remainders separately. Summing the full
    // endpoint maxima could exceed Number.MAX_SAFE_INTEGER before division.
    let whole = 0;
    let odd = 0;
    for (const max of maxima) {
      whole += Math.min(remainingSubtotal - whole, Math.floor(max / 2));
      odd += max % 2;
    }
    return whole + Math.min(remainingSubtotal - whole, Math.floor(odd / 2));
  };
}

interface SearchFrame {
  readonly index: number;
  entered: boolean;
  undo?: () => void;
}

/** Optimise candidates produced by the generator for these expanded cart units. */
export function optimizePromotions(
  units: readonly CartUnit[], input: readonly PromotionCandidate[], { maxNodes = 100_000 } = {},
) {
  if (!Number.isSafeInteger(maxNodes) || maxNodes < 1) {
    throw new RangeError('maxNodes must be a positive safe integer');
  }
  const start = performance.now();
  const cartSubtotal = subtotal(units);
  const prices = new Map(units.map((unit) => [unit.id, unit.unitPriceMinor]));
  const candidates = [...input].sort(compareApplicationOrder);
  const suffix = new Array<number>(candidates.length + 1).fill(0);
  for (let index = candidates.length - 1; index >= 0; index--) {
    suffix[index] = suffix[index + 1]
      + Math.min(cartSubtotal - suffix[index + 1], candidates[index].savingsMinor);
  }

  const groups = new Map<string, string>();
  const activeRules = new Map<string, number>();
  const used = new Map<string, UnitUse>();
  const pairSavingsBound = buildPairSavingsBound(units, candidates, used);
  const selected: AppliedPromotion[] = [];
  let nonStackableRule: string | undefined;
  let saved = 0;
  let bestSavings = 0;
  let best: AppliedPromotion[] = [];
  const optimalIds = new Set<string>();
  let nodesExplored = 0;
  let branchesPruned = 0;

  function diagnostics(optimumProven: boolean): SearchDiagnostics {
    return { candidateCount: candidates.length, nodesExplored, branchesPruned,
      durationMs: performance.now() - start, optimumProven };
  }

  function include(candidate: PromotionCandidate): (() => void) | undefined {
    if (conflict(candidate, activeRules, groups, nonStackableRule, used)) return;
    const single = candidate.ruleType === 'fixed' || candidate.ruleType === 'percentage';
    const priorUses = candidate.consumedUnitIds.map((id) => used.get(id));
    const remaining = single
      ? prices.get(candidate.consumedUnitIds[0])! - (priorUses[0]?.savings ?? 0)
      : cartSubtotal - saved;
    const gain = Math.min(candidate.savingsMinor, remaining);
    if (gain <= 0) return;

    const priorNonStackable = nonStackableRule;
    if (!candidate.stackable) nonStackableRule = candidate.ruleId;
    const group = candidate.exclusivityGroup;
    const newGroup = group !== undefined && !groups.has(group);
    if (newGroup) groups.set(group, candidate.ruleId);
    const count = activeRules.get(candidate.ruleId) ?? 0;
    activeRules.set(candidate.ruleId, count + 1);
    candidate.consumedUnitIds.forEach((id, index) => {
      used.set(id, {
        shareable: shareable(candidate),
        savings: (priorUses[index]?.savings ?? 0) + (single ? gain : 0),
      });
    });
    selected.push({ candidate, appliedSavingsMinor: gain });
    saved += gain;
    return () => {
      saved -= gain;
      selected.pop();
      candidate.consumedUnitIds.forEach((id, index) => {
        const previous = priorUses[index];
        if (previous === undefined) used.delete(id);
        else used.set(id, previous);
      });
      if (count === 0) activeRules.delete(candidate.ruleId);
      else activeRules.set(candidate.ruleId, count);
      if (newGroup) groups.delete(group);
      nonStackableRule = priorNonStackable;
    };
  }

  function finishBranch(): void {
    if (selected.some(({ candidate }) =>
      candidate.requiredReservedUnitIds?.some((unitId) => !used.has(unitId)))) return;
    if (saved > bestSavings) optimalIds.clear();
    for (const { candidate } of selected) optimalIds.add(candidate.id);
    const ordered = [...selected].sort(comparePriority);
    if (saved > bestSavings || winsTie(ordered, best)) {
      bestSavings = saved;
      best = ordered;
    }
  }

  // An explicit stack avoids the JavaScript recursion limit on large candidate lists.
  const stack: SearchFrame[] = [{ index: 0, entered: false }];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (frame.entered) {
      frame.undo?.();
      stack.pop();
      stack.push({ index: frame.index + 1, entered: false });
      continue;
    }
    if (nodesExplored === maxNodes) throw new SearchBudgetExceededError(diagnostics(false));
    nodesExplored++;
    const remainingSubtotal = cartSubtotal - saved;
    const remainingTarget = bestSavings - saved;
    if (Math.min(remainingSubtotal, suffix[frame.index]) < remainingTarget
      || (remainingTarget > 0 && pairSavingsBound
        && pairSavingsBound(frame.index, remainingSubtotal) < remainingTarget)) {
      branchesPruned++;
      stack.pop();
    } else if (frame.index === candidates.length) {
      finishBranch();
      stack.pop();
    } else {
      frame.undo = include(candidates[frame.index]);
      if (frame.undo === undefined) {
        branchesPruned++;
        stack.pop();
      } else {
        frame.entered = true;
      }
      stack.push({ index: frame.index + 1, entered: false });
    }
  }

  const chosenIds = new Set(best.map(({ candidate }) => candidate.id));
  for (const candidate of candidates) {
    if (chosenIds.has(candidate.id)) include(candidate);
  }
  const rejections = candidates.filter(({ id }) => !chosenIds.has(id)).map((candidate) => {
    let reason: SelectionRejection;
    if (optimalIds.has(candidate.id)) reason = 'tie_break';
    else {
      reason = conflict(candidate, activeRules, groups, nonStackableRule, used)
        ?? (candidate.requiredReservedUnitIds?.some((id) => !used.has(id))
          ? 'reward_not_cheapest' : 'worse_total');
    }
    return { candidate, reason };
  }).sort((a, b) => compareIdentity(a.candidate, b.candidate));

  return { totalSavingsMinor: bestSavings, applications: best, rejections, diagnostics: diagnostics(true) };
}

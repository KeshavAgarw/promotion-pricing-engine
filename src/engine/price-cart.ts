import type { Cart } from '../types/cart.js';
import type { PricingContext } from '../types/pricing.js';
import type { PromotionRule, RuleRejection } from '../types/promotion.js';
import { allocateDiscounts } from './allocation.js';
import { generatePromotionCandidates } from './candidate-generator.js';
import { compareIds, expandCart, subtotal } from './cart.js';
import { optimizePromotions } from './optimizer.js';

/** Pure pricing result. Call optimizePromotions directly for search diagnostics. */
export function priceCart(
  cart: Cart, rules: readonly PromotionRule[], context: PricingContext,
  options?: {
    maxNodes?: number;
    skippedRejections?: readonly RuleRejection[];
    observeStage?: (name: string, duration: number) => void;
  },
) {
  let started = options?.observeStage ? performance.now() : 0;
  const generated = generatePromotionCandidates(cart, rules, context, options?.skippedRejections);
  options?.observeStage?.('candidates', performance.now() - started);
  const units = expandCart(cart);
  const originalSubtotalMinor = subtotal(units);
  started = options?.observeStage ? performance.now() : 0;
  const optimized = optimizePromotions(units, generated.candidates, options);
  options?.observeStage?.('optimization', performance.now() - started);
  started = options?.observeStage ? performance.now() : 0;
  const breakdown = allocateDiscounts(cart, optimized.applications);
  options?.observeStage?.('allocation', performance.now() - started);
  const finalTotalMinor = originalSubtotalMinor - optimized.totalSavingsMinor;
  const allUnitIds = units.map(({ id }) => id);
  const applications = optimized.applications.map(({ candidate, appliedSavingsMinor }) => ({
    ...candidate,
    appliedSavingsMinor,
    affectedUnitIds: candidate.scope === 'order' ? allUnitIds : candidate.consumedUnitIds,
  }));
  const rejections = [
    ...generated.rejections.map(({ ruleId, reason }) => ({
      ruleId, candidateId: null, reason: 'not_eligible' as const, detail: reason,
    })),
    ...optimized.rejections.map(({ candidate, reason }) => ({
      ruleId: candidate.ruleId, candidateId: candidate.id, reason,
    })),
  ].sort((a, b) => compareIds(a.ruleId, b.ruleId) || compareIds(a.candidateId ?? '', b.candidateId ?? ''));
  const affectedUnitIds = [...new Set(applications.flatMap((application) => application.affectedUnitIds))]
    .sort(compareIds);

  return {
    originalSubtotalMinor,
    totalDiscountMinor: optimized.totalSavingsMinor,
    finalTotalMinor,
    breakdown,
    applications,
    affectedUnitIds,
    rejections,
    trace: [
      { event: 'subtotal' as const, amountMinor: originalSubtotalMinor },
      ...applications.map(({ id, appliedSavingsMinor }) => ({
        event: 'applied' as const, candidateId: id, amountMinor: appliedSavingsMinor,
      })),
      ...rejections.map((rejection) => ({ event: 'rejected' as const, ...rejection })),
      { event: 'final_total' as const, amountMinor: finalTotalMinor },
    ],
  };
}

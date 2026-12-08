import type { AllocatedDiscount, PricingBreakdown } from '../types/breakdown.js';
import type { Cart } from '../types/cart.js';
import { cartUnitId } from './cart.js';
import { compareApplicationOrder, type AppliedPromotion } from './optimizer.js';

interface UnitBalance {
  readonly unitId: string;
  readonly lineId: string;
  readonly position: number;
  readonly originalPriceMinor: number;
  readonly discounts: AllocatedDiscount[];
  netPriceMinor: number;
}

function allocateShare(unit: UnitBalance, amount: number, { candidate }: AppliedPromotion): void {
  if (amount === 0) return;
  unit.netPriceMinor -= amount;
  unit.discounts.push({ applicationId: candidate.id, ruleId: candidate.ruleId, discountMinor: amount });
}

function allocateApplication(targets: readonly UnitBalance[], application: AppliedPromotion): void {
  const amount = application.appliedSavingsMinor;
  if (amount === 0) return;
  const remaining = targets.reduce((sum, unit) => sum + unit.netPriceMinor, 0);
  if (!Number.isSafeInteger(amount) || amount < 0 || amount > remaining) {
    throw new RangeError(`Applied savings exceed allocation capacity for ${application.candidate.id}`);
  }

  if (targets.length === 1) {
    allocateShare(targets[0], amount, application);
    return;
  }
  if (amount === remaining) {
    for (const unit of targets) allocateShare(unit, unit.netPriceMinor, application);
    return;
  }

  const denominator = BigInt(remaining);
  const numerator = BigInt(amount);
  let unallocated = amount;
  const shares = targets.filter((unit) => unit.netPriceMinor > 0).map((unit) => {
    const weighted = numerator * BigInt(unit.netPriceMinor);
    const floor = Number(weighted / denominator);
    unallocated -= floor;
    return { unit, floor, remainder: weighted % denominator };
  });
  shares.sort((a, b) => {
    if (a.remainder === b.remainder) return b.unit.position - a.unit.position;
    return a.remainder > b.remainder ? -1 : 1;
  });
  shares.forEach(({ unit, floor }, index) =>
    allocateShare(unit, floor + Number(index < unallocated), application));
}

/** Allocate the optimiser's applied savings against the validated cart. */
export function allocateDiscounts(cart: Cart, applications: readonly AppliedPromotion[]): PricingBreakdown {
  const balances: UnitBalance[] = [];
  const unitsByLine = cart.lines.map((line) => Array.from({ length: line.quantity }, (_, index) => {
    const balance: UnitBalance = {
      unitId: cartUnitId(line.id, index),
      lineId: line.id,
      position: balances.length,
      originalPriceMinor: line.unitPriceMinor,
      netPriceMinor: line.unitPriceMinor,
      discounts: [],
    };
    balances.push(balance);
    return balance;
  }));
  const byId = new Map(balances.map((unit) => [unit.unitId, unit]));

  for (const application of [...applications].sort((a, b) => compareApplicationOrder(a.candidate, b.candidate))) {
    const { candidate } = application;
    const targetIds = candidate.ruleType === 'buyXGetY' ? candidate.rewardUnitIds : candidate.consumedUnitIds;
    const targets = candidate.scope === 'order' ? balances : targetIds.map((id) => {
      const balance = byId.get(id);
      if (!balance) throw new RangeError(`Unknown allocation unit: ${id}`);
      return balance;
    });
    allocateApplication(targets, application);
  }

  return {
    units: balances.map(({ position: _position, ...unit }) => ({
      ...unit,
      totalDiscountMinor: unit.originalPriceMinor - unit.netPriceMinor,
    })),
    lines: cart.lines.map((line, index) => {
      const originalSubtotalMinor = line.quantity * line.unitPriceMinor;
      const finalSubtotalMinor = unitsByLine[index].reduce((sum, unit) => sum + unit.netPriceMinor, 0);
      return {
        lineId: line.id,
        productId: line.productId,
        quantity: line.quantity,
        originalSubtotalMinor,
        totalDiscountMinor: originalSubtotalMinor - finalSubtotalMinor,
        finalSubtotalMinor,
      };
    }),
  };
}

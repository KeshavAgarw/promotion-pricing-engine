import type { Discount } from '../types/promotion.js';

export const BASIS_POINTS_PER_WHOLE = 10_000;

export function discountSavings(priceMinor: number, discount: Discount): number {
  if (discount.type === 'fixed') {
    return Math.min(priceMinor, discount.amountMinor);
  }

  // The intermediate product may exceed Number.MAX_SAFE_INTEGER.
  return Number(
    BigInt(priceMinor) * BigInt(discount.basisPoints) / BigInt(BASIS_POINTS_PER_WHOLE),
  );
}

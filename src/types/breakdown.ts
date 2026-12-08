export interface AllocatedDiscount {
  readonly applicationId: string;
  readonly ruleId: string;
  readonly discountMinor: number;
}

export interface UnitBreakdown {
  readonly unitId: string;
  readonly lineId: string;
  readonly originalPriceMinor: number;
  readonly discounts: readonly AllocatedDiscount[];
  readonly totalDiscountMinor: number;
  readonly netPriceMinor: number;
}

export interface LineBreakdown {
  readonly lineId: string;
  readonly productId: string;
  readonly quantity: number;
  readonly originalSubtotalMinor: number;
  readonly totalDiscountMinor: number;
  readonly finalSubtotalMinor: number;
}

export interface PricingBreakdown {
  readonly units: readonly UnitBreakdown[];
  readonly lines: readonly LineBreakdown[];
}

export type RefundRequest =
  | { readonly type: 'units'; readonly unitIds: readonly string[] }
  | { readonly type: 'lineQuantity'; readonly lineId: string; readonly quantity: number }
  | { readonly type: 'line'; readonly lineId: string }
  | { readonly type: 'order' };

export interface RefundResult {
  readonly unitIds: readonly string[];
  readonly refundMinor: number;
}

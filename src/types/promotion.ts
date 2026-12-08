export type UnitSelector =
  | { readonly kind: 'product'; readonly productId: string }
  | { readonly kind: 'category'; readonly category: string };

export type Discount =
  | { readonly type: 'percentage'; readonly basisPoints: number }
  | { readonly type: 'fixed'; readonly amountMinor: number };

export interface UnitRequirement {
  readonly selector: UnitSelector;
  readonly quantity: number;
}

interface RuleMetadata {
  readonly id: string;
  readonly priority: number;
  readonly stackable: boolean;
  readonly exclusivityGroup?: string;
  readonly eligibility?: {
    readonly nthVisitInMonth?: number;
    readonly oncePer30Days?: boolean;
  };
}

export type PromotionRule = RuleMetadata & (
  | (Discount & { readonly selector: UnitSelector })
  | {
    readonly type: 'buyXGetY';
    readonly buy: UnitRequirement;
    readonly reward: UnitRequirement;
  }
  | {
    readonly type: 'bundle';
    readonly items: readonly UnitRequirement[];
    readonly bundlePriceMinor: number;
  }
  | {
    readonly type: 'spendThreshold';
    readonly thresholdMinor: number;
    readonly discount: Discount;
  }
);

export interface PromotionCandidate {
  readonly id: string;
  readonly ruleId: string;
  readonly ruleType: PromotionRule['type'];
  readonly priority: number;
  readonly stackable: boolean;
  readonly exclusivityGroup?: string;
  readonly scope: 'unit' | 'order';
  readonly maxApplicationsPerQuote: 1 | null;
  readonly customerLimited?: true;
  readonly savingsMinor: number;
  readonly consumedUnitIds: readonly string[];
  readonly rewardUnitIds: readonly string[];
  readonly requiredReservedUnitIds?: readonly string[];
}

export type RejectionReason =
  | 'customer_required'
  | 'nth_visit_not_met'
  | 'cooldown_active'
  | 'threshold_not_met'
  | 'no_matching_units'
  | 'insufficient_units'
  | 'no_savings';

export interface RuleRejection {
  readonly ruleId: string;
  readonly reason: RejectionReason;
}

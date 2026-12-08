export interface CustomerContext {
  readonly customerId: string;
  readonly completedVisits: readonly string[];
  readonly redemptions: readonly {
    readonly ruleId: string;
    readonly redeemedAt: string;
  }[];
}

export interface PricingContext {
  readonly pricedAt: string;
  readonly customer?: CustomerContext;
}

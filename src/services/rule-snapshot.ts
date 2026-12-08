import { compareIds } from '../engine/cart.js';
import { customerRejection } from '../engine/rule-matcher.js';
import { validatePromotionRules } from '../engine/validation.js';
import type { Cart } from '../types/cart.js';
import type { PricingContext } from '../types/pricing.js';
import type { PromotionRule, RuleRejection, UnitSelector } from '../types/promotion.js';

function freezeJson(value: unknown): void {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freezeJson(child);
    Object.freeze(value);
  }
}

function anchor(rule: PromotionRule): UnitSelector | undefined {
  switch (rule.type) {
    case 'percentage':
    case 'fixed':
      return rule.selector;
    case 'buyXGetY':
      return rule.buy.selector;
    case 'bundle':
      return rule.items[0].selector;
    case 'spendThreshold':
      return;
  }
}

export interface RuleSnapshot {
  readonly versionId: string;
  readonly rules: readonly PromotionRule[];
  readonly forCart: (cart: Cart, context: PricingContext) => {
    rules: PromotionRule[];
    skippedRejections: RuleRejection[];
  };
}

export function compileSnapshot(versionId: string, input: unknown): RuleSnapshot {
  validatePromotionRules(input);
  const rules = structuredClone([...input]).sort((a, b) => compareIds(a.id, b.id));
  freezeJson(rules);
  const byProduct = new Map<string, PromotionRule[]>();
  const byCategory = new Map<string, PromotionRule[]>();
  const orderRules: PromotionRule[] = [];
  for (const rule of rules) {
    const selector = anchor(rule);
    if (!selector) {
      orderRules.push(rule);
      continue;
    }
    const [index, key] = selector.kind === 'product'
      ? [byProduct, selector.productId] as const : [byCategory, selector.category] as const;
    const matches = index.get(key) ?? [];
    matches.push(rule);
    index.set(key, matches);
  }
  return Object.freeze({
    versionId,
    rules,
    forCart(cart: Cart, context: PricingContext) {
      const relevant = new Set(orderRules);
      for (const line of cart.lines) {
        for (const rule of byProduct.get(line.productId) ?? []) relevant.add(rule);
        for (const rule of byCategory.get(line.category) ?? []) relevant.add(rule);
      }
      const skippedRejections: RuleRejection[] = [];
      for (const rule of rules) {
        if (relevant.has(rule)) continue;
        skippedRejections.push({
          ruleId: rule.id,
          reason: customerRejection(rule, context)
            ?? (rule.type === 'percentage' || rule.type === 'fixed' ? 'no_matching_units' : 'insufficient_units'),
        });
      }
      return { rules: [...relevant], skippedRejections };
    },
  });
}

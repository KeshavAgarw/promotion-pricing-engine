import type { Cart } from '../types/cart.js';
import type { PricingContext } from '../types/pricing.js';
import type { PromotionRule } from '../types/promotion.js';
import { BASIS_POINTS_PER_WHOLE } from './money.js';

export const MAX_CART_UNITS = 100;

function object(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function array(value: unknown, label: string): readonly unknown[] {
  if (!Array.isArray(value)) {
    throw new TypeError(`${label} must be an array`);
  }
  return value;
}

function nonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function integer(value: unknown, label: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`${label} must be a safe integer between ${min} and ${max}`);
  }
  return value;
}

function boolean(value: unknown, label: string): void {
  if (typeof value !== 'boolean') {
    throw new TypeError(`${label} must be a boolean`);
  }
}

function addUniqueId(ids: Set<string>, value: unknown, label: string): void {
  const id = nonEmptyString(value, label);
  if (ids.has(id)) {
    throw new TypeError(`Duplicate ${label}: ${id}`);
  }
  ids.add(id);
}

export function validateCart(value: unknown): asserts value is Cart {
  const cart = object(value, 'cart');
  const ids = new Set<string>();
  let subtotalMinor = 0n;
  let units = 0;
  for (const input of array(cart.lines, 'cart.lines')) {
    const line = object(input, 'cart line');
    addUniqueId(ids, line.id, 'line ID');
    nonEmptyString(line.productId, 'productId');
    nonEmptyString(line.category, 'category');
    const quantity = integer(line.quantity, 'quantity', 1, MAX_CART_UNITS);
    const price = integer(line.unitPriceMinor, 'unitPriceMinor', 0);
    units += quantity;
    if (units > MAX_CART_UNITS) {
      throw new RangeError(`Cart exceeds the ${MAX_CART_UNITS}-unit limit`);
    }
    subtotalMinor += BigInt(quantity) * BigInt(price);
    if (subtotalMinor > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new RangeError('Cart subtotal exceeds Number.MAX_SAFE_INTEGER');
    }
  }
}

function validateSelector(value: unknown): void {
  const selector = object(value, 'selector');
  switch (selector.kind) {
    case 'product':
      nonEmptyString(selector.productId, 'selector.productId');
      break;
    case 'category':
      nonEmptyString(selector.category, 'selector.category');
      break;
    default:
      throw new TypeError('Unknown selector kind');
  }
}

function validateDiscount(discount: Record<string, unknown>): void {
  switch (discount.type) {
    case 'percentage':
      integer(discount.basisPoints, 'basisPoints', 1, BASIS_POINTS_PER_WHOLE);
      break;
    case 'fixed':
      integer(discount.amountMinor, 'amountMinor', 1);
      break;
    default:
      throw new TypeError('Unknown discount type');
  }
}

function validateRequirement(value: unknown): number {
  const requirement = object(value, 'unit requirement');
  validateSelector(requirement.selector);
  return integer(requirement.quantity, 'requirement.quantity', 1, MAX_CART_UNITS);
}

export function validatePromotionRules(value: unknown): asserts value is readonly PromotionRule[] {
  const ids = new Set<string>();
  for (const input of array(value, 'promotion rules')) {
    const rule = object(input, 'promotion rule');
    addUniqueId(ids, rule.id, 'rule ID');
    integer(rule.priority, 'priority', Number.MIN_SAFE_INTEGER);
    boolean(rule.stackable, 'stackable');
    if (rule.exclusivityGroup !== undefined) {
      nonEmptyString(rule.exclusivityGroup, 'exclusivityGroup');
    }
    if (rule.eligibility !== undefined) {
      const eligibility = object(rule.eligibility, 'eligibility');
      for (const condition of Object.keys(eligibility)) {
        if (condition !== 'nthVisitInMonth' && condition !== 'oncePer30Days') {
          throw new TypeError(`Unknown eligibility condition: ${condition}`);
        }
      }
      if (eligibility.nthVisitInMonth !== undefined) {
        integer(eligibility.nthVisitInMonth, 'nthVisitInMonth', 1);
      }
      if (eligibility.oncePer30Days !== undefined) {
        boolean(eligibility.oncePer30Days, 'oncePer30Days');
      }
    }

    switch (rule.type) {
      case 'percentage':
      case 'fixed':
        validateSelector(rule.selector);
        validateDiscount(rule);
        break;
      case 'buyXGetY': {
        const units = validateRequirement(rule.buy) + validateRequirement(rule.reward);
        if (units > MAX_CART_UNITS) {
          throw new RangeError('Buy X Get Y quantities exceed the cart unit limit');
        }
        break;
      }
      case 'bundle': {
        const items = array(rule.items, 'bundle items');
        let units = 0;
        for (const item of items) {
          units += validateRequirement(item);
          if (units > MAX_CART_UNITS) {
            throw new RangeError('Bundle quantities exceed the cart unit limit');
          }
        }
        if (units < 2) {
          throw new RangeError('A bundle requires at least two units');
        }
        integer(rule.bundlePriceMinor, 'bundlePriceMinor', 0);
        break;
      }
      case 'spendThreshold':
        integer(rule.thresholdMinor, 'thresholdMinor', 1);
        validateDiscount(object(rule.discount, 'threshold discount'));
        break;
      default:
        throw new TypeError('Unknown promotion rule type');
    }
  }
}

function validateTimestamp(value: unknown, label: string): void {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(value)) {
    const time = Date.parse(value);
    const canonical = value.length === 20 ? value.replace('Z', '.000Z') : value;
    if (Number.isFinite(time) && new Date(time).toISOString() === canonical) {
      return;
    }
  }
  throw new TypeError(`${label} must be a valid UTC ISO timestamp`);
}

export function validatePricingContext(value: unknown): asserts value is PricingContext {
  const context = object(value, 'pricing context');
  validateTimestamp(context.pricedAt, 'pricedAt');
  if (context.customer === undefined) {
    return;
  }

  const customer = object(context.customer, 'customer');
  nonEmptyString(customer.customerId, 'customerId');
  for (const visit of array(customer.completedVisits, 'completedVisits')) {
    validateTimestamp(visit, 'completed visit');
  }
  for (const input of array(customer.redemptions, 'redemptions')) {
    const redemption = object(input, 'redemption');
    nonEmptyString(redemption.ruleId, 'redemption.ruleId');
    validateTimestamp(redemption.redeemedAt, 'redeemedAt');
  }
}

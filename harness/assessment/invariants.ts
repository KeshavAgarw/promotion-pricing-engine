import { isDeepStrictEqual } from 'node:util';
import type { priceCart } from '../../src/engine/price-cart.js';
import type { Cart } from '../../src/types/cart.js';
import type { RefundResult } from '../../src/types/breakdown.js';
import type { PricingContext } from '../../src/types/pricing.js';
import type { PromotionCandidate, PromotionRule } from '../../src/types/promotion.js';
import { bruteForce, evaluate } from './exhaustive.js';
import { cooldownMs, describeCandidate, eligible, enumerateSmall, originalUnits, sum } from './reference-candidates.js';

export type PricingResult = ReturnType<typeof priceCart>;
export interface Inputs { cart: Cart; rules: readonly PromotionRule[]; context: PricingContext }

const natural = (value: number) => Number.isSafeInteger(value) && value >= 0;

export function checkPricing({ cart, rules, context }: Inputs, result: PricingResult, exact = false): string[] {
  const errors: string[] = [];
  const check = (condition: boolean, message: string) => { if (!condition) errors.push(message); };
  const original = originalUnits(cart);
  const byUnit = new Map(original.map((unit) => [unit.id, unit]));
  const byRule = new Map(rules.map((rule) => [rule.id, rule]));
  const recorded = result.breakdown.units;
  const lines = result.breakdown.lines;
  const recordedIds = new Set(recorded.map(({ unitId }) => unitId));
  check(recordedIds.size === recorded.length && recorded.length === original.length, 'monetary.unit coverage');
  check(new Set(lines.map(({ lineId }) => lineId)).size === lines.length
    && lines.length === cart.lines.length, 'monetary.line coverage');
  check([result.originalSubtotalMinor, result.totalDiscountMinor, result.finalTotalMinor].every(natural),
    'monetary.non-negative safe totals');
  check(result.originalSubtotalMinor === sum(original.map(({ unitPriceMinor }) => unitPriceMinor))
    && result.originalSubtotalMinor - result.totalDiscountMinor === result.finalTotalMinor, 'monetary.quote totals');
  check(sum(recorded.map(({ totalDiscountMinor }) => totalDiscountMinor)) === result.totalDiscountMinor
    && sum(lines.map(({ totalDiscountMinor }) => totalDiscountMinor)) === result.totalDiscountMinor, 'monetary.discount reconciliation');
  check(sum(recorded.map(({ netPriceMinor }) => netPriceMinor)) === result.finalTotalMinor
    && sum(lines.map(({ finalSubtotalMinor }) => finalSubtotalMinor)) === result.finalTotalMinor, 'monetary.net reconciliation');

  const applications = new Map(result.applications.map((app) => [app.id, app]));
  check(applications.size === result.applications.length, 'promotion.duplicate application');
  const allocated = new Map<string, number>();
  for (const unit of recorded) {
    const originalUnit = byUnit.get(unit.unitId);
    check(originalUnit?.lineId === unit.lineId && originalUnit.unitPriceMinor === unit.originalPriceMinor,
      `monetary.original unit ${unit.unitId}`);
    check([unit.originalPriceMinor, unit.totalDiscountMinor, unit.netPriceMinor].every(natural)
      && unit.originalPriceMinor - unit.totalDiscountMinor === unit.netPriceMinor
      && sum(unit.discounts.map(({ discountMinor }) => discountMinor)) === unit.totalDiscountMinor,
    `monetary.unit amounts ${unit.unitId}`);
    for (const discount of unit.discounts) {
      const application = applications.get(discount.applicationId);
      const targets = application?.ruleType === 'buyXGetY' ? application.rewardUnitIds : application?.consumedUnitIds;
      check(natural(discount.discountMinor) && discount.discountMinor > 0 && application?.ruleId === discount.ruleId
        && (application?.scope === 'order' || targets?.includes(unit.unitId) === true),
      `monetary.allocation target ${unit.unitId}/${discount.applicationId}`);
      allocated.set(discount.applicationId, (allocated.get(discount.applicationId) ?? 0) + discount.discountMinor);
    }
  }
  for (const line of lines) {
    const source = cart.lines.find(({ id }) => id === line.lineId);
    const units = recorded.filter(({ lineId }) => lineId === line.lineId);
    check(source?.productId === line.productId && source.quantity === line.quantity
      && line.originalSubtotalMinor === source.quantity * source.unitPriceMinor
      && [line.originalSubtotalMinor, line.totalDiscountMinor, line.finalSubtotalMinor].every(natural)
      && units.length === line.quantity && sum(units.map(({ netPriceMinor }) => netPriceMinor)) === line.finalSubtotalMinor
      && sum(units.map(({ totalDiscountMinor }) => totalDiscountMinor)) === line.totalDiscountMinor
      && line.originalSubtotalMinor - line.totalDiscountMinor === line.finalSubtotalMinor,
    `monetary.line amounts ${line.lineId}`);
  }

  const reserved = new Set(result.applications.flatMap(({ consumedUnitIds }) => consumedUnitIds));
  const independent: PromotionCandidate[] = [];
  for (const app of result.applications) {
    const rule = byRule.get(app.ruleId);
    check(rule !== undefined, `promotion.missing from rule version ${app.ruleId}`);
    if (!rule) continue;
    check(eligible(rule, context), `promotion.customer eligibility ${app.ruleId}`);
    const used = app.consumedUnitIds.map((id) => byUnit.get(id));
    const rewards = app.rewardUnitIds.map((id) => byUnit.get(id));
    const expected = used.every((unit) => unit !== undefined) && rewards.every((unit) => unit !== undefined)
      ? describeCandidate(rule, original, used, rewards) : undefined;
    const { appliedSavingsMinor, affectedUnitIds, ...nominal } = app;
    check(expected !== undefined && isDeepStrictEqual(nominal, expected), `promotion.application metadata ${app.id}`);
    check(isDeepStrictEqual(affectedUnitIds, app.scope === 'order' ? original.map(({ id }) => id).sort() : app.consumedUnitIds),
      `promotion.affected units ${app.id}`);
    if (expected) independent.push(expected);
    check(expected?.requiredReservedUnitIds?.every((id) => reserved.has(id)) ?? true,
      `promotion.cheapest reward reservations ${app.id}`);
    check(natural(appliedSavingsMinor) && appliedSavingsMinor > 0
      && allocated.get(app.id) === appliedSavingsMinor, `monetary.application savings ${app.id}`);
  }
  if (independent.length === applications.size) {
    const independentlyPriced = evaluate(original, independent);
    check(independentlyPriced !== undefined,
      'promotion.incompatible selection (overlap, stackability, exclusivity, rule limit or reward reservation)');
    if (independentlyPriced) {
      check(independentlyPriced.remaining === result.finalTotalMinor
        && result.applications.every((app) => independentlyPriced.applied.get(app.id) === app.appliedSavingsMinor),
      'monetary.independent applied savings');
    }
  }

  const expectedTrace = [
    { event: 'subtotal', amountMinor: result.originalSubtotalMinor },
    ...result.applications.map((app) => ({ event: 'applied', candidateId: app.id, amountMinor: app.appliedSavingsMinor })),
    ...result.rejections.map((rejection) => ({ event: 'rejected', ...rejection })),
    { event: 'final_total', amountMinor: result.finalTotalMinor },
  ];
  check(isDeepStrictEqual(result.trace, expectedTrace), 'determinism.trace reconciliation');
  if (exact) {
    const { units, candidates } = enumerateSmall(cart, rules, context);
    const reference = bruteForce(units, candidates);
    check(result.finalTotalMinor === reference.remaining, 'determinism.exhaustive optimum');
    check(isDeepStrictEqual(result.applications.map(({ id }) => id), reference.ordered.map(({ id }) => id)),
      'determinism.exhaustive tie-breaking');
  }
  return errors;
}

export function checkDeterminism(first: PricingResult, repeated: PricingResult, reordered: PricingResult): string[] {
  return [
    ...(!isDeepStrictEqual(first, repeated) ? ['determinism.repeat mismatch'] : []),
    ...(!isDeepStrictEqual(first, reordered) ? ['determinism.rule ordering mismatch'] : []),
  ];
}

export function checkRefunds(result: PricingResult, history: readonly RefundResult[], complete = false): string[] {
  const units = new Map(result.breakdown.units.map(({ unitId, netPriceMinor }) => [unitId, netPriceMinor]));
  const used = new Set<string>();
  const errors: string[] = [];
  for (const refund of history) {
    let expected = 0;
    for (const id of refund.unitIds) {
      if (used.has(id)) errors.push(`refund.duplicate ${id}`);
      used.add(id);
      const price = units.get(id);
      if (price === undefined) errors.push(`refund.unknown unit ${id}`);
      else expected += price;
    }
    if (refund.refundMinor !== expected) errors.push('refund.original net price mismatch');
  }
  if (complete && ([...units.keys()].some((id) => !used.has(id))
    || sum(history.map(({ refundMinor }) => refundMinor)) !== result.finalTotalMinor)) {
    errors.push('refund.whole-order reconciliation');
  }
  return errors;
}

interface Quote extends Omit<Inputs, 'rules'> {
  id: string;
  versionId: string;
  algorithmVersion: string;
  result: PricingResult;
}
interface RuleVersion { id: string; rules: readonly PromotionRule[] }
interface Replay { id: string; versionId: string; algorithmVersion: string; result: PricingResult; matches: boolean }

export function checkHistorical(
  quote: Quote, version: RuleVersion, replay: Replay, activeVersionAtAdmission?: string,
): string[] {
  const errors = checkPricing({ ...quote, rules: version.rules }, quote.result);
  if (quote.versionId !== version.id || (activeVersionAtAdmission !== undefined && quote.versionId !== activeVersionAtAdmission)) {
    errors.push('historical.wrong rule version');
  }
  if (!replay.matches || quote.id !== replay.id || quote.versionId !== replay.versionId
    || quote.algorithmVersion !== replay.algorithmVersion || !isDeepStrictEqual(quote.result, replay.result)) {
    errors.push('historical.replay mismatch');
  }
  return errors;
}

interface Order { id: string; quoteId: string; customerId: string; versionId: string; confirmedAt: string; result: PricingResult }
interface Visit { orderId: string; customerId: string; visitedAt: string }
interface Redemption { orderId: string; quoteId: string; customerId: string; versionId: string; ruleId: string; redeemedAt: string }

export function checkPurchaseHistory(input: {
  orders: readonly Order[]; visits: readonly Visit[]; redemptions: readonly Redemption[];
  quotes: readonly Quote[]; versions: readonly RuleVersion[];
}): string[] {
  const errors: string[] = [];
  const seenOrders = new Set<string>();
  const seenQuotes = new Set<string>();
  for (const order of input.orders) {
    if (seenOrders.has(order.id) || seenQuotes.has(order.quoteId)) errors.push('distributed.duplicate order');
    seenOrders.add(order.id);
    seenQuotes.add(order.quoteId);
    const quote = input.quotes.find(({ id }) => id === order.quoteId);
    const version = input.versions.find(({ id }) => id === order.versionId);
    if (!quote || !version || quote.versionId !== order.versionId || quote.context.customer?.customerId !== order.customerId) {
      errors.push('distributed.order provenance');
      continue;
    }
    if (!isDeepStrictEqual(order.result.applications, quote.result.applications)
      || !isDeepStrictEqual(order.result.breakdown, quote.result.breakdown)
      || order.result.finalTotalMinor !== quote.result.finalTotalMinor) errors.push('distributed.confirmed terms');
    errors.push(...checkPricing({ ...quote, rules: version.rules }, order.result));
    const visits = input.visits.filter(({ orderId }) => orderId === order.id);
    if (visits.length !== 1 || visits[0].customerId !== order.customerId
      || Date.parse(visits[0].visitedAt) !== Date.parse(order.confirmedAt)) errors.push('distributed.visit reconciliation');
    const applied = new Set(order.result.applications.map((app) => app.ruleId));
    const expected = version.rules.filter((rule) => applied.has(rule.id)
      && (rule.eligibility?.oncePer30Days || rule.eligibility?.nthVisitInMonth !== undefined)).map(({ id }) => id).sort();
    const redeemed = input.redemptions.filter(({ orderId }) => orderId === order.id);
    if (!isDeepStrictEqual(expected, redeemed.map(({ ruleId }) => ruleId).sort()) || redeemed.some((row) =>
      row.quoteId !== order.quoteId || row.versionId !== order.versionId || row.customerId !== order.customerId
      || Date.parse(row.redeemedAt) !== Date.parse(order.confirmedAt))) errors.push('distributed.redemption reconciliation');
  }
  if ([...input.visits, ...input.redemptions].some(({ orderId }) => !seenOrders.has(orderId))) errors.push('distributed.orphan history');

  const previous = new Map<string, number>();
  for (const row of [...input.redemptions].sort((a, b) => Date.parse(a.redeemedAt) - Date.parse(b.redeemedAt))) {
    const at = Date.parse(row.redeemedAt);
    const key = JSON.stringify([row.customerId, row.ruleId]);
    const last = previous.get(key);
    const rule = input.versions.find(({ id }) => id === row.versionId)?.rules.find(({ id }) => id === row.ruleId);
    if (rule?.eligibility?.oncePer30Days && last !== undefined && at - last < cooldownMs) {
      errors.push('distributed.cooldown duplicate redemption');
    }
    previous.set(key, at);
  }
  return errors;
}

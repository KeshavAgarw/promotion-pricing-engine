import { isDeepStrictEqual } from 'node:util';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { priceCart } from '../../src/engine/price-cart.js';
import { calculateRefund } from '../../src/engine/refund.js';
import { goldenCases, type GoldenCase } from './golden-cases.js';
import { greedy } from './exhaustive.js';
import { enumerateSmall } from './reference-candidates.js';
import { checkDeterminism, checkPricing, checkRefunds } from './invariants.js';

export function runGoldenCase(item: GoldenCase) {
  const { cart, rules, context, expected } = item;
  const errors: string[] = [];
  let greedyTotal: number | undefined;
  const equal = (label: string, actual: unknown, wanted: unknown) => {
    if (!isDeepStrictEqual(actual, wanted)) {
      errors.push(`${label}: expected ${JSON.stringify(wanted)}, got ${JSON.stringify(actual)}`);
    }
  };
  try {
    const result = priceCart(cart, rules, context);
    equal('original subtotal', result.originalSubtotalMinor, expected.originalSubtotalMinor);
    equal('discount', result.totalDiscountMinor, expected.totalDiscountMinor);
    equal('final total', result.finalTotalMinor, expected.finalTotalMinor);
    equal('applied rule IDs and savings', result.applications.map((app) => [app.ruleId, app.appliedSavingsMinor]),
      expected.applications);
    for (const [rule, reason] of expected.rejections ?? []) {
      equal(`rejection ${rule}/${reason}`, result.rejections.some((entry) =>
        entry.ruleId === rule && (entry.reason === reason || ('detail' in entry && entry.detail === reason))), true);
    }
    if (expected.lineDiscounts) equal('line discounts', result.breakdown.lines.map((x) => x.totalDiscountMinor), expected.lineDiscounts);
    if (expected.unitDiscounts) equal('unit discounts', result.breakdown.units.map((x) => x.totalDiscountMinor), expected.unitDiscounts);
    if (expected.refund) {
      const refund = calculateRefund(result.breakdown, expected.refund.request);
      equal('refund', refund.refundMinor, expected.refund.refundMinor);
      errors.push(...checkRefunds(result, [refund]));
    }
    errors.push(...checkPricing(item, result, true));
    errors.push(...checkDeterminism(result, priceCart(cart, rules, context), priceCart(cart, [...rules].reverse(), context)));
    if (expected.greedyTotal !== undefined) {
      const { units, candidates } = enumerateSmall(cart, rules, context);
      greedyTotal = greedy(units, candidates).remaining;
      equal('greedy total', greedyTotal, expected.greedyTotal);
      if (greedyTotal <= result.finalTotalMinor) errors.push('This case did not defeat greedy');
    }
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  return { id: item.id, description: item.description, passed: errors.length === 0, errors,
    expectedFinalMinor: expected.finalTotalMinor, ...(greedyTotal === undefined ? {} : { greedyTotal }) };
}

export function runGoldenPack() {
  const cases = goldenCases.map(runGoldenCase);
  const passed = cases.filter((item) => item.passed).length;
  const greedyCounterexamples = cases.filter((item) => item.passed && item.greedyTotal !== undefined).length;
  const errors = [];
  if (cases.length !== 40 || new Set(cases.map(({ id }) => id)).size !== 40) errors.push('Expected exactly 40 unique golden cases');
  if (greedyCounterexamples < 8) errors.push('Expected at least eight passing greedy counterexamples');
  return { ok: passed === 40 && errors.length === 0, passed, failed: cases.length - passed, greedyCounterexamples, errors, cases };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = runGoldenPack();
  for (const item of report.cases) {
    console.error(`${item.passed ? 'PASS' : 'FAIL'} ${item.id} ${item.description}`);
    item.errors.forEach((message) => console.error(`  ${message}`));
  }
  console.error(`${report.passed} passed, ${report.failed} failed, ${report.greedyCounterexamples} greedy counterexamples`);
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.ok ? 0 : 1;
}

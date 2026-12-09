import { readFileSync } from 'node:fs';
import { checkDeterminism, checkHistorical, checkPricing, checkPurchaseHistory, checkRefunds } from './invariants.js';

type PricingEvidence = {
  kind: 'pricing';
  inputs: Parameters<typeof checkPricing>[0];
  result: Parameters<typeof checkPricing>[1];
  exact?: boolean;
  repeated?: Parameters<typeof checkPricing>[1];
  reordered?: Parameters<typeof checkPricing>[1];
  refunds?: Parameters<typeof checkRefunds>[1];
  completeRefund?: boolean;
};
type Evidence = PricingEvidence
  | { kind: 'historical'; args: Parameters<typeof checkHistorical> }
  | { kind: 'purchase'; records: Parameters<typeof checkPurchaseHistory>[0] };

try {
  const input: Evidence = JSON.parse(readFileSync(process.argv[2] ?? 0, 'utf8'));
  let errors: string[];
  switch (input.kind) {
    case 'pricing':
      errors = checkPricing(input.inputs, input.result, input.exact);
      if (input.repeated && input.reordered) {
        errors.push(...checkDeterminism(input.result, input.repeated, input.reordered));
      } else if (input.repeated || input.reordered) {
        errors.push('determinism.both repeated and reordered results are required');
      }
      if (input.refunds || input.completeRefund) {
        errors.push(...checkRefunds(input.result, input.refunds ?? [], input.completeRefund));
      }
      break;
    case 'historical':
      errors = checkHistorical(...input.args);
      break;
    case 'purchase':
      errors = checkPurchaseHistory(input.records);
      break;
    default:
      throw new Error('Expected pricing, historical, or purchase evidence');
  }
  console.log(JSON.stringify({ ok: errors.length === 0, errors }, null, 2));
  process.exitCode = errors.length ? 1 : 0;
} catch (error) {
  console.log(JSON.stringify({ ok: false, errors: [error instanceof Error ? error.message : String(error)] }));
  process.exitCode = 1;
}

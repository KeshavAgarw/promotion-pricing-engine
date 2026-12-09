import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PromotionRule } from '../../src/types/promotion.js';
import { bundle, category, fixed, free, GOLDEN_TIME, goldenCases, history, item, order, percent, product } from './golden-cases.js';
import { phase7Fixture } from './load-fixture.js';
import { seededRandom } from './random.js';

export function randomScenario(seed: number, index: number, lineCount = 3, ruleCount = 3) {
  if (!Number.isSafeInteger(seed) || !Number.isSafeInteger(index) || index < 0
    || !Number.isSafeInteger(lineCount) || lineCount < 1 || lineCount > 50
    || !Number.isSafeInteger(ruleCount) || ruleCount < 0 || ruleCount > 1000) throw new RangeError('Invalid generator parameters');
  const random = seededRandom(seed ^ Math.imul(index, 2654435761));
  const productId = (i: number) => `product-${i}`;
  const lines = Array.from({ length: lineCount }, (_, i) =>
    item(`line-${i}`, random(1501), 1 + random(2), productId(i), `category-${random(3)}`));
  const rules: PromotionRule[] = Array.from({ length: ruleCount }, (_, i) => {
    const id = `rule-${i}`;
    const index = random(lineCount);
    const other = (index + 1) % lineCount;
    const selector = random(3) === 0 ? category(`category-${random(3)}`) : product(productId(index));
    const kind = random(lineCount === 1 ? 3 : 5);
    const rule = [
      () => fixed(id, selector, 1 + random(800)),
      () => percent(id, selector, 1 + random(10_000)),
      () => order(id, 1 + random(1800), 1 + random(1000)),
      () => bundle(id, random(1900), productId(index), productId(other)),
      () => free(id, productId(index), productId(other)),
    ][kind]();
    const policy = random(5);
    return {
      ...rule, priority: random(5) - 2, stackable: random(4) !== 0,
      ...(random(4) === 0 ? { exclusivityGroup: `group-${random(2)}` } : {}),
      ...(policy === 0 ? { eligibility: { oncePer30Days: true } } : {}),
      ...(policy === 1 ? { eligibility: { nthVisitInMonth: 2 } } : {}),
    };
  });
  const customer = random(4) === 0 ? undefined : history(
    random(2) === 0 ? ['2026-03-02T12:00:00Z'] : ['2026-02-28T12:00:00Z'],
    rules.filter(() => random(4) === 0).map(({ id }) => ({
      ruleId: id, redeemedAt: random(2) === 0 ? '2026-03-10T00:00:00Z' : '2026-02-10T00:00:00Z',
    })),
  );
  return { seed, index, cart: { lines }, rules, context: { pricedAt: GOLDEN_TIME, ...(customer ? { customer } : {}) } };
}

function option(args: string[], key: string, fallback: number) {
  const position = args.indexOf(key);
  const value = position === -1 ? fallback : Number(args[position + 1]);
  if (!Number.isSafeInteger(value)) throw new Error(`Invalid ${key}`);
  return value;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode = 'random', ...args] = process.argv.slice(2);
  const seed = option(args, '--seed', 7265);
  const count = option(args, '--count', mode === 'concurrent' ? 200 : 10);
  const index = option(args, '--index', 0);
  if (count < 1 || count > 10_000 || index < 0) throw new Error('Invalid count or index');
  const generate = (i: number) => randomScenario(seed, i + index,
    option(args, '--lines', mode === 'load-random' ? 30 : 3),
    option(args, '--rules', mode === 'load-random' ? 500 : 3));
  let output;
  switch (mode) {
    case 'golden': output = goldenCases; break;
    case 'load': output = phase7Fixture(); break;
    case 'random': output = Array.from({ length: count }, (_, i) => generate(i)); break;
    case 'load-random': output = generate(0); break;
    case 'historical':
      output = Array.from({ length: count }, (_, i) => {
        const current = generate(i);
        return { ...current, nextVersion: randomScenario(seed + 1, i + index,
          current.cart.lines.length, current.rules.length).rules };
      });
      break;
    case 'concurrent': {
      const suffix = `${seed}-${index}`;
      output = {
        seed, index, cart: { lines: [item('line', 1000, 1, 'shirt', 'clothing')] },
        rules: [{ ...fixed(`restricted-${suffix}`, product('shirt'), 200), eligibility: { oncePer30Days: true } }],
        context: { pricedAt: GOLDEN_TIME, customer: { ...history(), customerId: `fixture-${suffix}` } },
        idempotencyKeys: Array.from({ length: count }, (_, i) => `fixture-${suffix}-${i}`),
      };
      break;
    }
    default: throw new Error(`Unknown dataset mode ${mode}`);
  }
  console.log(JSON.stringify(output, null, 2));
}

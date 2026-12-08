import { generatePromotionCandidates } from '../dist/engine/candidate-generator.js';
import { expandCart } from '../dist/engine/cart.js';
import { priceCart } from '../dist/engine/price-cart.js';
import { optimizePromotions, SearchBudgetExceededError } from '../dist/engine/optimizer.js';

const lineCount = 30;
const ruleCount = 500;
const samples = 30;
const warmups = 5;
const maxNodes = 100_000;
const context = { pricedAt: '2026-03-15T12:00:00Z' };
const metadata = { priority: 0, stackable: true };
const productId = (index) => `product-${index}`;
const selector = (index) => ({ kind: 'product', productId: productId(index) });
const cart = { lines: Array.from({ length: lineCount }, (_, index) => ({
  id: `line-${index}`, productId: productId(index), category: 'catalog',
  quantity: 1, unitPriceMinor: 1_000 + 25 * index,
})) };
const units = expandCart(cart);

function itemRules(relevant) {
  return Array.from({ length: ruleCount }, (_, index) => ({
    ...metadata, id: `item-${index}`, type: 'fixed',
    selector: selector(index < relevant ? index % lineCount : lineCount + index),
    amountMinor: 50 + index % 100,
  }));
}

const overlappingBundles = Array.from({ length: 90 }, (_, index) => {
  const first = index % lineCount;
  const second = (first + 1 + Math.floor(index / lineCount)) % lineCount;
  return {
    ...metadata, id: `bundle-${index}`, type: 'bundle',
    items: [first, second].map((item) => ({ selector: selector(item), quantity: 1 })),
    bundlePriceMinor: 1_200 + 25 * (first + second) - index % 17,
  };
});

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.ceil(p * sorted.length) - 1];
}

function benchmark(name, relevantRules, rules) {
  const generationMs = [];
  const optimisationMs = [];
  const searchNodes = [];
  const branchesPruned = [];
  const pricingMs = [];
  let pricingBudgetFailures = 0;
  let finalTotalMinor = null;
  let candidateCount;
  let budgetFailures = 0;

  for (let iteration = -warmups; iteration < samples; iteration++) {
    const generationStart = performance.now();
    const { candidates } = generatePromotionCandidates(cart, rules, context);
    const generationDuration = performance.now() - generationStart;

    let diagnostics;
    try {
      diagnostics = optimizePromotions(units, candidates, { maxNodes }).diagnostics;
    } catch (error) {
      if (!(error instanceof SearchBudgetExceededError)) throw error;
      diagnostics = error.diagnostics;
    }
    if (iteration < 0) continue;

    candidateCount = candidates.length;
    generationMs.push(generationDuration);
    optimisationMs.push(diagnostics.durationMs);
    searchNodes.push(diagnostics.nodesExplored);
    branchesPruned.push(diagnostics.branchesPruned);
    if (!diagnostics.optimumProven) budgetFailures++;
  }

  // Time the actual pricing entry point in a separate pass.
  for (let iteration = -warmups; iteration < samples; iteration++) {
    const started = performance.now();
    try {
      finalTotalMinor = priceCart(cart, rules, context, { maxNodes }).finalTotalMinor;
    } catch (error) {
      if (!(error instanceof SearchBudgetExceededError)) throw error;
      if (iteration >= 0) pricingBudgetFailures++;
    }
    if (iteration >= 0) pricingMs.push(performance.now() - started);
  }

  const metrics = (measurements) => ({
    p50: Number(percentile(measurements, 0.5).toFixed(3)),
    p95: Number(percentile(measurements, 0.95).toFixed(3)),
  });
  return {
    name, relevantRules, candidateCount, generationMs: metrics(generationMs),
    optimisationMs: metrics(optimisationMs), searchNodes: metrics(searchNodes),
    branchesPruned: metrics(branchesPruned), pricingMs: metrics(pricingMs),
    finalTotalMinor, budgetFailures, pricingBudgetFailures, optimumProven: budgetFailures === 0 && pricingBudgetFailures === 0,
  };
}

console.log(JSON.stringify({
  lineCount, ruleCount, samples, warmups, maxNodes,
  scenarios: [
    benchmark('sparse item discounts', 10, itemRules(10)),
    benchmark('dense stackable item discounts', 150, itemRules(150)),
    benchmark('overlapping bundles', 90, [...overlappingBundles, ...itemRules(0).slice(90)]),
  ],
}, null, 2));

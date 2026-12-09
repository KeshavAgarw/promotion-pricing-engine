import { expect, it } from 'vitest';
import { goldenCases } from '../harness/assessment/golden-cases.js';
import { runGoldenCase } from '../harness/assessment/golden-runner.js';

it.each(goldenCases)('$id $description', (item) => {
  const check = runGoldenCase(item);
  expect(check.errors).toEqual([]);
});

it('includes exactly forty unique cases and eight distinct authored greedy counterexamples', () => {
  expect(goldenCases).toHaveLength(40);
  expect(new Set(goldenCases.map(({ id }) => id)).size).toBe(40);
  expect(goldenCases.filter(({ expected }) => expected.greedyTotal !== undefined).length).toBeGreaterThanOrEqual(8);
});

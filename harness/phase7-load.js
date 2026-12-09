import { phase7Fixture } from './assessment/load-fixture.js';
import http from 'k6/http';
import { scenario } from 'k6/execution';
import { Counter, Trend } from 'k6/metrics';

const base = __ENV.BASE_URL || 'http://127.0.0.1:3000';
const seconds = Number(__ENV.STAGE_SECONDS || 8);
const rates = (__ENV.RATES || '25,50,100,200').split(',').map(Number);
const warmup = Number(__ENV.WARMUP_SECONDS || 5);
const names = ['http_input', 'cart_validation', 'pool_acquire', 'active_lookup', 'compiled_snapshot',
  'customer_history', 'rule_index', 'candidates', 'optimization', 'allocation',
  'quote_serialization', 'quote_insert', 'response_serialization', 'service', 'event_loop_p95'];
const name = (rate) => `rate_${rate}`;
const metrics = Object.fromEntries(rates.map((rate) => [name(rate), {
  attempts: new Counter(`attempts_${rate}`),
  successes: new Counter(`successes_${rate}`),
  errors: new Counter(`errors_${rate}`),
  budget: new Counter(`budget_${rate}`),
  backend1: new Counter(`backend1_${rate}`),
  backend2: new Counter(`backend2_${rate}`),
  duration: new Trend(`duration_${rate}`, true),
  lookup: new Trend(`lookup_${rate}`, true),
  active: new Trend(`pool_active_${rate}`),
  waiting: new Trend(`pool_waiting_${rate}`),
  profile: Object.fromEntries(names.map((key) => [key, new Trend(`profile_${rate}_${key}`, true)])),
  profileSamples: new Counter(`sampled_${rate}`),
}]));

export const options = {
  scenarios: {
    ...(warmup ? { warmup: {
      executor: 'constant-arrival-rate', rate: rates[0], timeUnit: '1s', duration: `${warmup}s`,
      preAllocatedVUs: Math.ceil(rates[0] / 2) + 4, maxVUs: Math.max(50, rates[0] * 2),
      gracefulStop: '3s',
    } } : {}),
    ...Object.fromEntries(rates.map((rate, index) => [name(rate), {
      executor: 'constant-arrival-rate', rate, timeUnit: '1s', duration: `${seconds}s`,
      startTime: `${(warmup ? warmup + 3 : 0) + index * (seconds + 4)}s`,
      preAllocatedVUs: Math.ceil(rate / 2) + 4, maxVUs: Math.max(50, rate * 2), gracefulStop: '3s',
    }])),
  },
  summaryTrendStats: ['p(50)', 'p(95)', 'p(99)', 'max'],
  thresholds: Object.fromEntries(rates.map((rate) => [`dropped_iterations{scenario:${name(rate)}}`, ['count>=0']])),
};

const { cart, rules, expectedTotal } = phase7Fixture();
const quoteBody = JSON.stringify({ cart });

export function setup() {
  const headers = { 'Content-Type': 'application/json' };
  const created = http.post(base + '/rules/versions', JSON.stringify({ rules }), { headers });
  if (created.status !== 201) throw new Error(`Creating rules returned ${created.status}`);
  const versionId = created.json('id');
  const activated = http.post(base + `/rules/versions/${versionId}/publish`, '{}', { headers });
  if (activated.status !== 200) throw new Error(`Publication returned ${activated.status}`);
  let customerId;
  if (__ENV.CUSTOMER_HISTORY === '1') {
    const createdCustomer = http.post(base + '/customers', '{}', { headers });
    if (createdCustomer.status !== 201) throw new Error('Unable to create benchmark customer');
    customerId = createdCustomer.json('id');
  }
  return { versionId, expectedTotal, customerId };
}

export default function ({ versionId, expectedTotal, customerId }) {
  const body = customerId ? JSON.stringify({ cart, customerId }) : quoteBody;
  const response = http.post(base + '/quotes', body, { headers: { 'Content-Type': 'application/json' }, timeout: '15s' });
  const sample = metrics[scenario.name];
  if (!sample) return;
  sample.attempts.add(1);
  const header = (key) => response.headers[key];
  const instance = header('X-Instance-Id');
  if (instance === 'backend1' || instance === 'backend2') sample[instance].add(1);
  if (header('X-Pool-Active')) sample.active.add(Number(header('X-Pool-Active')));
  if (header('X-Pool-Waiting')) sample.waiting.add(Number(header('X-Pool-Waiting')));
  if (response.status === 201 && response.json('versionId') === versionId
    && response.json('result.finalTotalMinor') === expectedTotal) {
    sample.successes.add(1);
    sample.duration.add(response.timings.duration);
    const timing = header('Server-Timing');
    if (timing) sample.lookup.add(Number(timing.split('=')[1]));
    const profile = header('X-Quote-Profile');
    if (profile) {
      sample.profileSamples.add(1);
      for (const entry of profile.split(',')) {
        const [stage, duration] = entry.split('=');
        if (sample.profile[stage]) sample.profile[stage].add(Number(duration));
      }
    }
  } else {
    sample.errors.add(1);
    if (response.status === 422 && response.json('error.code') === 'pricing_budget_exceeded') sample.budget.add(1);
  }
}


export function handleSummary({ metrics: report }) {
  const value = (metric, key) => report[metric]?.values[key] ?? 0;
  const trend = (metric) => ['50', '95', '99'].map((p) => Number(value(metric, `p(${p})`).toFixed(3)));
  const results = rates.map((rate) => {
    const attempted = value(`attempts_${rate}`, 'count');
    const successful = value(`successes_${rate}`, 'count');
    const errors = value(`errors_${rate}`, 'count');
    return {
      offeredRps: rate, achievedRps: attempted / seconds, successfulRps: successful / seconds,
      attempted, successful, errors, errorRate: attempted ? errors / attempted : 0,
      dropped: value(`dropped_iterations{scenario:${name(rate)}}`, 'count'),
      budgetFailures: value(`budget_${rate}`, 'count'),
      backend1: value(`backend1_${rate}`, 'count'), backend2: value(`backend2_${rate}`, 'count'),
      successfulLatencyMsP50P95P99: trend(`duration_${rate}`), lookupMsP50P95P99: trend(`lookup_${rate}`),
      profileSamples: value(`sampled_${rate}`, 'count'),
      profileMsP50P95P99: Object.fromEntries(names.filter((key) => report[`profile_${rate}_${key}`])
        .map((key) => [key, trend(`profile_${rate}_${key}`)])),
      observedPoolActive: value(`pool_active_${rate}`, 'max'), observedPoolWaiting: value(`pool_waiting_${rate}`, 'max'),
    };
  });
  return { stdout: JSON.stringify({ seconds, warmup, cartLines: 30, activeRules: 500, stages: results }, null, 2) + '\n' };
}

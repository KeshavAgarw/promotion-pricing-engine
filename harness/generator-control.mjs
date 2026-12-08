import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL
  ?? 'postgresql://pricing:pricing@127.0.0.1:5432/pricing', max: 1 });
const directory = await mkdtemp(join(tmpdir(), 'pricing-generator-control-'));
let server;
try {
  // Use a previously persisted large response to exercise transfer and JSON parsing.
  const { rows: [quote] } = await pool.query(`select id, version_id as "versionId", result, cart, context,
    algorithm_version as "algorithmVersion", created_at as "createdAt"
    from quotes where jsonb_array_length(cart->'lines')=30 order by created_at desc limit 1`);
  if (!quote) throw new Error('Run the 30-line pricing benchmark before the generator control');
  const body = Buffer.from(JSON.stringify(quote));
  server = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      response.writeHead(201, { 'content-type': 'application/json', 'content-length': body.length });
      response.end(body);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const script = join(directory, 'control.js');
  await writeFile(script, `
import http from 'k6/http';
import { Counter } from 'k6/metrics';
const ok = new Counter('control_success');
export const options = {
  scenarios: { control: { executor: 'constant-arrival-rate', rate: 200, timeUnit: '1s',
    duration: '12s', preAllocatedVUs: 105, maxVUs: 400 } },
  summaryTrendStats: ['p(50)', 'p(95)', 'p(99)'],
};
export default function () {
  const r = http.post('http://127.0.0.1:${server.address().port}/control',
    ${JSON.stringify(JSON.stringify({ cart: quote.cart }))}, { headers: { 'Content-Type': 'application/json' } });
  if (r.status === 201 && r.json('versionId') === ${JSON.stringify(quote.versionId)}
    && r.json('result.finalTotalMinor') === ${quote.result.finalTotalMinor}) ok.add(1);
}
export function handleSummary({ metrics }) {
  return { stdout: JSON.stringify({ generatorControlOnly: true, responseBytes: ${body.length},
    success: metrics.control_success?.values.count ?? 0, dropped: metrics.dropped_iterations?.values.count ?? 0,
    latencyMs: metrics.http_req_duration.values }) + '\\n' };
}`);
  const { stdout } = await promisify(execFile)(process.env.K6_BIN ?? 'k6', ['run', '--quiet', script], {
    env: { ...process.env, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' },
  });
  process.stdout.write(stdout);
} finally {
  if (server) await new Promise((resolve) => server.close(resolve));
  await pool.end();
  await rm(directory, { recursive: true, force: true });
}

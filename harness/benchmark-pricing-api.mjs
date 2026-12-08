import { randomUUID } from 'node:crypto';
import { buildApp } from '../dist/app.js';
import { createDatabase } from '../dist/db/client.js';
import { migrateDatabase } from '../dist/db/migrate.js';
import { quotes } from '../dist/db/schema.js';

if (!process.env.TEST_DATABASE_URL) throw new Error('Set TEST_DATABASE_URL to a PostgreSQL URL with database creation privileges');

const admin = createDatabase(process.env.TEST_DATABASE_URL);
const name = 'pricing_bench_' + randomUUID().replaceAll('-', '');
const url = new URL(process.env.TEST_DATABASE_URL);
url.pathname = '/' + name;
let database;
let app;
let created = false;

try {
  await admin.pool.query(`CREATE DATABASE "${name}"`);
  created = true;
  database = createDatabase(url.toString());
  await migrateDatabase(database.pool);
  app = buildApp({}, { db: database.db });
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const post = async (path, body, status) => {
    const response = await fetch(address + path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const result = await response.json();
    if (response.status !== status) throw new Error(`${path} returned ${response.status}: ${JSON.stringify(result)}`);
    return result;
  };

  const cart = { lines: Array.from({ length: 30 }, (_, i) => ({
    id: `line-${i}`, productId: `item-${i}`, category: 'catalog', quantity: 1, unitPriceMinor: 1_000 + 25 * i,
  })) };
  const rules = Array.from({ length: 500 }, (_, i) => ({
    id: `rule-${i}`, priority: 0, stackable: true, type: 'fixed', amountMinor: 50 + i % 100,
    selector: { kind: 'product', productId: `item-${i < 60 ? i % 30 : 30 + i}` },
  }));
  const version = await post('/rules/versions', { rules }, 201);
  await post(`/rules/versions/${version.id}/publish`, {}, 200);

  const samples = [];
  let finalTotalMinor;
  for (let iteration = -10; iteration < 100; iteration++) {
    const started = performance.now();
    const quote = await post('/quotes', { cart }, 201);
    const duration = performance.now() - started;
    if (quote.versionId !== version.id || quote.result.finalTotalMinor !== 36_105
      || quote.result.breakdown.units.length !== 30) {
      throw new Error('Unexpected benchmark quote');
    }
    finalTotalMinor = quote.result.finalTotalMinor;
    if (iteration >= 0) samples.push(duration);
  }
  samples.sort((a, b) => a - b);
  const persistedQuotes = await database.db.$count(quotes);
  if (persistedQuotes !== 110) throw new Error('Unexpected number of persisted quotes');
  console.log(JSON.stringify({
    transport: 'loopback HTTP', samples: samples.length, warmups: 10, cartLines: 30,
    activeRules: 500, relevantRules: 60, persistedQuotes, finalTotalMinor,
    pricingMs: { p50: samples[49], p95: samples[94] },
  }, null, 2));
} finally {
  try {
    await app?.close();
    await database?.pool.end();
    if (created) await admin.pool.query(`DROP DATABASE "${name}"`);
  } finally {
    await admin.pool.end();
  }
}

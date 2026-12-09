import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Pool } from 'pg';

const assessment = process.env.ASSESSMENT_CHECK === '1'
  ? await import('../dist/assessment/harness/assessment/invariants.js')
  : undefined;

const exec = promisify(execFile);
const base = process.env.BASE_URL ?? 'http://127.0.0.1:3000';
const db = new Pool({ connectionString: process.env.DATABASE_URL
  ?? 'postgresql://pricing:pricing@127.0.0.1:5432/pricing' });
db.on('error', () => { /* Idle connections are interrupted by the deliberate database restart. */ });
const cart = { lines: [{ id: 'line', productId: 'shirt', category: 'clothing', quantity: 1, unitPriceMinor: 1_000 }] };
const offer = (amountMinor, id, eligibility) => ({
  id, type: 'fixed', selector: { kind: 'product', productId: 'shirt' },
  priority: 0, stackable: true, amountMinor, eligibility,
});
const replicas = ['backend1', 'backend2'];

async function request(path, payload, headers = {}, address = base) {
  const started = performance.now();
  const response = await fetch(address + path, {
    method: payload === undefined ? 'GET' : 'POST',
    ...(payload === undefined ? {} : { body: JSON.stringify(payload), headers: { 'content-type': 'application/json', ...headers } }),
    signal: AbortSignal.timeout(35_000),
  });
  const text = await response.text();
  return {
    status: response.status, body: response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text,
    instance: response.headers.get('x-instance-id'), timing: response.headers.get('server-timing'),
    poolActive: Number(response.headers.get('x-pool-active')), poolWaiting: Number(response.headers.get('x-pool-waiting')),
    ms: performance.now() - started,
  };
}

function status(response, expected) {
  assert.equal(response.status, expected, JSON.stringify(response).slice(0, 1000));
  return response;
}

const version = async (rules) => status(await request('/rules/versions', { rules }), 201).body.id;
const publish = async (id) => status(await request(`/rules/versions/${id}/publish`, {}), 200);
const quote = async (customerId) => status(await request('/quotes', { cart, customerId }), 201);
const redeem = (id, key) => request(`/quotes/${id}/redeem`, {}, { 'idempotency-key': key });
const compose = (...args) => exec('docker', ['compose', ...args], { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
const pointer = async () => (await db.query('select version_id from active_version')).rows[0].version_id;
const log = (name, data) => console.log(JSON.stringify({ name, ...data }));

async function storedQuote(id) {
  const { rows: [row] } = await db.query(`select q.id, q.version_id as "versionId",
    q.algorithm_version as "algorithmVersion", q.cart, q.context, q.result, v.rules
    from quotes q join rule_versions v on v.id=q.version_id where q.id=$1`, [id]);
  assert(row, `Missing persisted quote/rule version for ${id}`);
  const { rules, ...quote } = row;
  return { quote, version: { id: quote.versionId, rules } };
}

async function assessOrder(order) {
  if (!assessment) return;
  const { quote, version } = await storedQuote(order.quoteId);
  const { rows: orders } = await db.query(`select id, quote_id as "quoteId", customer_id as "customerId",
    version_id as "versionId", confirmed_at::text as "confirmedAt", result from orders where customer_id=$1`, [order.customerId]);
  const { rows: visits } = await db.query(`select order_id as "orderId", customer_id as "customerId",
    visited_at::text as "visitedAt" from customer_visits where customer_id=$1`, [order.customerId]);
  const { rows: redemptions } = await db.query(`select order_id as "orderId", quote_id as "quoteId",
    customer_id as "customerId", version_id as "versionId", rule_id as "ruleId",
    redeemed_at::text as "redeemedAt" from redemptions where customer_id=$1`, [order.customerId]);
  assert.deepEqual(assessment.checkPurchaseHistory({ orders, visits, redemptions, quotes: [quote], versions: [version] }), []);
}

async function direct(instance, path, payload, headers = {}, count = 1) {
  const program = `
const request = ${request.toString()};
const [path, payload, headers, count] = JSON.parse(process.argv[1]);
const results = [];
for (let i = 0; i < count; i++) results.push(await request(path, payload ?? undefined, headers, 'http://127.0.0.1:3000'));
console.log(JSON.stringify(results));`;
  const { stdout } = await compose('exec', '-T', instance, 'node', '--input-type=module', '-e', program,
    JSON.stringify([path, payload, headers, count]));
  return JSON.parse(stdout);
}

async function waitFor(action, label) {
  const end = performance.now() + 25_000;
  let last;
  while (performance.now() < end) {
    try { if (await action()) return; } catch (error) { last = error; }
    await delay(60);
  }
  throw new Error(`Timed out: ${label}`, { cause: last });
}

function summary(values) {
  const ordered = [...values].sort((a, b) => a - b);
  assert(ordered.length > 0 && ordered.every(Number.isFinite));
  return Object.fromEntries([50, 95, 99].map((p) =>
    [`p${p}`, Number(ordered[Math.ceil(p / 100 * ordered.length) - 1].toFixed(3))]));
}
const timing = (result) => result.timing ? Number(result.timing.split('=')[1]) : NaN;

async function batches(count, size, run) {
  const results = [];
  for (let start = 0; start < count; start += size) {
    results.push(...await Promise.all(Array.from({ length: Math.min(size, count - start) },
      (_, offset) => run(start + offset))));
  }
  return results;
}

async function gate(statement, run) {
  const connection = await db.connect();
  try {
    await connection.query('BEGIN');
    await connection.query(statement);
    return await run(() => connection.query('COMMIT'));
  } finally {
    await connection.query('ROLLBACK');
    connection.release();
  }
}

const blocked = (pattern) => waitFor(async () => (await db.query(
  "select pid from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and query like $1",
  [pattern])).rowCount > 0, pattern);

async function loseResponse(path, payload, headers, afterCommit) {
  const forwarded = Promise.withResolvers();
  let downstream;
  const relay = createServer((_incoming, outgoing) => {
    downstream = outgoing;
    request(path, payload, headers).then(forwarded.resolve, forwarded.reject);
  });
  await new Promise((resolve) => relay.listen(0, '127.0.0.1', resolve));
  const receiving = request(path, payload, headers, `http://127.0.0.1:${relay.address().port}`).then(
    () => { throw new Error('Test caller unexpectedly received the response'); }, (error) => error);
  try {
    const response = await forwarded.promise;
    await afterCommit(response);
    return response;
  } finally {
    downstream?.destroy();
    await receiving;
    await new Promise((resolve) => relay.close(resolve));
  }
}

try {
  const oldId = await version([offer(150, 'old-offer')]);
  const newId = await version([offer(350, 'new-offer')]);
  const specs = new Map([[oldId, [850, 'old-offer']], [newId, [650, 'new-offer']]]);
  function verify(response, expected) {
    const { versionId, result } = status(response, 201).body;
    if (expected) assert.equal(versionId, expected);
    const [total, rule] = specs.get(versionId);
    assert.equal(result.finalTotalMinor, total);
    assert.equal(result.breakdown.units[0].netPriceMinor, total);
    assert.deepEqual(result.applications.map(({ ruleId, appliedSavingsMinor }) => [ruleId, appliedSavingsMinor]),
      [[rule, 1_000 - total]]);
    assert.deepEqual(result.trace.map(({ event, amountMinor }) => [event, amountMinor]),
      [['subtotal', 1_000], ['applied', 1_000 - total], ['final_total', total]]);
    return response;
  }
  const both = async (expected) => {
    for (const instance of replicas) {
      const [response] = await direct(instance, '/quotes', { cart });
      assert.equal(response.instance, instance);
      verify(response, expected);
    }
  };

  await publish(oldId);
  const historical = await batches(200, 12, async () => verify(await quote(), oldId));
  await gate('lock table quotes in access exclusive mode', async (release) => {
    const pending = quote();
    await blocked('insert into "quotes"%');
    await publish(newId);
    await release();
    verify(await pending, oldId);
    await both(newId);
  });

  let running = true;
  const flowing = [];
  const workers = Array.from({ length: 6 }, async () => {
    while (running) flowing.push(verify(await quote()));
  });
  const after = [];
  const publishMs = [];
  try {
    for (const id of [oldId, newId, oldId, newId]) {
      publishMs.push((await publish(id)).ms);
      after.push(...await batches(12, 6, async () => {
        const result = verify(await quote(), id);
        if (assessment) {
          const saved = await storedQuote(result.body.id);
          assert.equal(saved.quote.versionId, id);
          assert.deepEqual(saved.quote.result, result.body.result);
          assert.deepEqual(assessment.checkPricing({ ...saved.quote, rules: saved.version.rules }, saved.quote.result), []);
        }
        return result;
      }));
    }
  } finally {
    running = false;
    await Promise.all(workers);
  }
  assert.deepEqual([...new Set([...flowing, ...after].map(({ instance }) => instance))].sort(), replicas);
  const concurrent = await Promise.all([publish(oldId), publish(newId)]);
  const settled = await pointer();
  assert(concurrent.some(({ body }) => body.id === settled));
  await both(settled);
  await batches(200, 12, async (index) => {
    const original = historical[index].body;
    const replay = status(await request(`/quotes/${original.id}/replay`), 200);
    assert.equal(replay.body.matches, true);
    assert.deepEqual(replay.body.result, original.result);
    if (assessment) {
      const { quote: persisted, version } = await storedQuote(original.id);
      assert.deepEqual(persisted.result, original.result);
      assert.deepEqual(assessment.checkHistorical(persisted, version, replay.body), []);
    }
  });
  log('publication', {
    continuousQuotes: flowing.length, postPublicationQuotes: after.length, heldOldQuote: 1, exactReplays: 200, replicas, independentChecks: Boolean(assessment),
    publicationMs: summary(publishMs), duringPublicationMs: summary(flowing.map(({ ms }) => ms)),
    activeLookupMs: summary(flowing.map(timing)),
  });

  status(await request('/rules/versions', { rules: [offer(-1, 'invalid')] }), 400);
  const failed = await version([offer(10, 'activation-fails')]);
  assert.match(failed, /^[a-f0-9-]{36}$/);
  await db.query(`alter table active_version add constraint harness_reject_activation check (version_id <> '${failed}') not valid`);
  try {
    status(await request(`/rules/versions/${failed}/publish`, {}), 500);
    assert.equal(await pointer(), settled);
    assert.equal((await db.query('select published_at from rule_versions where id=$1', [failed])).rows[0].published_at, null);
    await both(settled);
  } finally {
    await db.query('alter table active_version drop constraint harness_reject_activation');
  }

  const pointerGate = 'select singleton from active_version for update';
  const waitingPublish = 'select%from "active_version"%for update%';
  await publish(oldId);
  await gate(pointerGate, async (release) => {
    const pending = direct('backend1', `/rules/versions/${newId}/publish`, {});
    await blocked(waitingPublish);
    await compose('restart', 'backend2');
    await waitFor(async () => (await direct('backend2', '/health'))[0].status === 200, 'backend2 restart');
    await release();
    status((await pending)[0], 200);
  });
  await both(newId);

  await gate(pointerGate, async () => {
    const pending = direct('backend1', `/rules/versions/${oldId}/publish`, {}).then(() => false, () => true);
    await blocked(waitingPublish);
    await compose('kill', '-s', 'SIGKILL', 'backend1');
    assert.equal(await pending, true);
  });
  assert.equal(await pointer(), newId);
  let transientErrors = 0;
  let healthySince;
  await waitFor(async () => {
    const result = await request('/health');
    if (result.status !== 200 || result.instance !== 'backend2') {
      if (result.status !== 200) transientErrors++;
      healthySince = undefined;
      return false;
    }
    healthySince ??= performance.now();
    // A single round-robin hit is not evidence that DNS/passive failover settled.
    // Probe across the configured two-second DNS/failure window before a POST.
    return performance.now() - healthySince >= 3_000;
  }, 'Nginx surviving backend');
  await publish(oldId);
  await compose('up', '--no-build', '--no-deps', '--wait', 'backend1');
  await both(oldId);

  const lostPublish = await loseResponse(`/rules/versions/${newId}/publish`, {}, {}, async (upstream) => {
    status(upstream, 200);
    assert.equal(await pointer(), newId);
    await compose('kill', '-s', 'SIGKILL', upstream.instance);
  });
  const survivor = replicas.find((instance) => instance !== lostPublish.instance);
  verify((await direct(survivor, '/quotes', { cart }))[0], newId);
  await compose('up', '--no-build', '--no-deps', '--wait', lostPublish.instance);
  await both(newId);
  log('publication-recovery', { invalidRejected: true, failedUpdateRolledBack: true, peerRestartedDuringPublish: true,
    killedBeforeCommit: true, peerDownDuringSuccessfulPublish: true, committedResponseLost: true, transientErrors });

  const diagnostics = { nginx: await batches(25, 1, () => quote()) };
  for (const instance of replicas) diagnostics[instance] = await direct(instance, '/quotes', { cart }, {}, 25);
  log('diagnostics', Object.fromEntries(Object.entries(diagnostics).map(([name, results]) => {
    results.forEach((result) => verify(result, newId));
    return [name, { quoteMs: summary(results.map(({ ms }) => ms)), lookupMs: summary(results.map(timing)) }];
  })));

  const restricted = `restricted-${oldId}`;
  const restrictedId = await version([offer(200, restricted, { oncePer30Days: true })]);
  await publish(restrictedId);
  let witness;
  for (let round = 1; round <= 3; round++) {
    const customer = status(await request('/customers', {}), 201).body.id;
    const originals = await batches(200, 16, () => quote(customer));
    assert(originals.every(({ body }) => body.versionId === restrictedId && body.result.finalTotalMinor === 800));
    const attempts = await Promise.all(originals.map(async ({ body }, index) => {
      const key = `phase7-${customer}-${index}`;
      return { key, result: await redeem(body.id, key) };
    }));
    const winners = attempts.filter(({ result }) => result.status === 201);
    const losers = attempts.filter(({ result }) => result.status === 409);
    assert.equal(winners.length, 1);
    assert.equal(losers.length, 199, JSON.stringify(attempts.filter(({ result }) => result.status !== 409 && result.status !== 201).slice(0, 2)));
    assert(losers.every(({ result }) => result.body.status === 'reconfirmation_required'
      && result.body.quote.result.finalTotalMinor === 1_000));
    assert.deepEqual([...new Set(attempts.map(({ result }) => result.instance))].sort(), replicas);
    const { result, key } = winners[0];
    const { order } = result.body;
    assert.equal(order.result.finalTotalMinor, 800);
    const { rows: [counts] } = await db.query(`select
      (select count(*)::int from orders where customer_id=$1) orders,
      (select count(*)::int from customer_visits where customer_id=$1) visits,
      (select count(*)::int from customer_visits where customer_id=$1 and order_id=$2) matching_visits,
      (select count(*)::int from redemptions where customer_id=$1) redemptions,
      (select count(*)::int from redemptions where customer_id=$1 and order_id=$2 and rule_id=$3 and version_id=$4
        and quote_id=$5) matching_redemptions,
      (select count(*)::int from confirmation_keys where order_id=$2 and quote_id=$5) winning_keys,
      (select count(*)::int from confirmation_keys where quote_id=any($6::uuid[]) and replacement_quote_id is not null) replacements`,
      [customer, order.id, restricted, restrictedId, order.quoteId, originals.map(({ body }) => body.id)]);
    assert.deepEqual(counts, { orders: 1, visits: 1, matching_visits: 1, redemptions: 1, matching_redemptions: 1, winning_keys: 1, replacements: 199 });
    await assessOrder(order);
    const peer = replicas.find((instance) => instance !== result.instance);
    const [retried] = await direct(peer, `/quotes/${order.quoteId}/redeem`, {}, { 'idempotency-key': key });
    assert.equal(retried.instance, peer);
    assert.deepEqual(status(retried, 201).body, result.body);
    witness = order;
    log('redemption', {
      round, counts, independentChecks: Boolean(assessment), replicaRequests: Object.fromEntries(replicas.map((instance) =>
        [instance, attempts.filter(({ result }) => result.instance === instance).length])),
      confirmationMs: summary(attempts.map(({ result }) => result.ms)),
      lockQueryMs: summary(attempts.map(({ result }) => timing(result))),
      observedPoolActive: Math.max(...attempts.map(({ result }) => result.poolActive)),
      observedPoolQueued: Math.max(...attempts.map(({ result }) => result.poolWaiting)),
    });
  }

  const customer = status(await request('/customers', {}), 201).body.id;
  const losingReplyQuote = (await quote(customer)).body;
  const lossKey = `lost-${customer}`;
  const lostPurchase = await loseResponse(`/quotes/${losingReplyQuote.id}/redeem`, {}, { 'idempotency-key': lossKey }, async (upstream) => {
    status(upstream, 201);
    const { rows } = await db.query('select order_id from confirmation_keys where key=$1', [lossKey]);
    assert.equal(rows[0].order_id, upstream.body.order.id);
  });
  const peer = replicas.find((instance) => instance !== lostPurchase.instance);
  const [lossRetry] = await direct(peer, `/quotes/${losingReplyQuote.id}/redeem`, {}, { 'idempotency-key': lossKey });
  assert.deepEqual(status(lossRetry, 201).body, lostPurchase.body);

  await compose('restart', ...replicas);
  for (const instance of replicas) {
    await waitFor(async () => (await direct(instance, '/rules/active'))[0].body.id === restrictedId, instance);
  }
  await compose('restart', 'db');
  await waitFor(async () => (await request('/rules/active')).body.id === restrictedId, 'PostgreSQL recovery');
  assert.deepEqual(status(await request(`/orders/${witness.id}`), 200).body, witness);
  assert.equal(status(await request(`/quotes/${witness.quoteId}/replay`), 200).body.matches, true);
  assert.equal(status(await request(`/rules/versions/${oldId}`), 200).body.id, oldId);
  assert.equal((await db.query('select count(*)::int as count from redemptions where order_id=$1', [witness.id])).rows[0].count, 1);
  log('restart-recovery', { bothBackends: true, postgres: true, quoteReplay: true,
    historicalRules: true, order: true, redemption: true, lostPurchaseResponseRecovered: true });
} finally {
  await db.end();
}

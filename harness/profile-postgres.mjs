import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL
  ?? 'postgresql://pricing:pricing@127.0.0.1:5432/pricing', max: 1 });
const duration = Number(process.argv[2] ?? 45);
const cpuUsage = () => Number(/^usage_usec (\d+)/m.exec(readFileSync('/sys/fs/cgroup/cpu.stat', 'utf8'))?.[1]);
const readNumber = (path) => Number(readFileSync('/sys/fs/cgroup/' + path, 'utf8').trim());
const counters = async () => (await pool.query(`select xact_commit::int, xact_rollback::int,
  tup_inserted::int, blks_read::int, blks_hit::int, deadlocks::int
  from pg_stat_database where datname=current_database()`)).rows[0];

try {
  const before = await counters();
  const initialCpu = cpuUsage();
  const started = performance.now();
  let peakMemoryBytes = 0;
  let sampleCount = 0;
  let peakActive = 0;
  const observations = new Map();
  while (performance.now() - started < duration * 1000) {
    const { rows } = await pool.query(`select
      case when query like 'insert into "quotes"%' then 'quote_insert'
           when query like 'select%from "active_version"%' then 'active_pointer'
           else 'other' end as operation,
      coalesce(wait_event_type || ':' || wait_event, 'executing') as wait
      from pg_stat_activity where datname=current_database() and pid <> pg_backend_pid() and state='active'`);
    peakActive = Math.max(peakActive, rows.length);
    peakMemoryBytes = Math.max(peakMemoryBytes, readNumber('memory.current'));
    sampleCount++;
    for (const { operation, wait } of rows) {
      const key = `${operation}/${wait}`;
      observations.set(key, (observations.get(key) ?? 0) + 1);
    }
    await delay(1_000);
  }
  const after = await counters();
  console.log(JSON.stringify({
    sampleCount, peakActive, peakMemoryBytes, memoryLimit: readNumber('memory.max'),
    cpuQuota: readFileSync('/sys/fs/cgroup/cpu.max', 'utf8').trim(),
    averageWorkspaceCpuCores: (cpuUsage() - initialCpu) / ((performance.now() - started) * 1000),
    observedWaits: Object.fromEntries(observations),
    databaseCounterDeltas: Object.fromEntries(Object.keys(before).map((key) => [key, after[key] - before[key]])),
  }, null, 2));
} finally {
  await pool.end();
}

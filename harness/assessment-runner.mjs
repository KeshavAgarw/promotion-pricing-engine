import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runGoldenPack } from '../dist/assessment/harness/assessment/golden-runner.js';

const mode = process.argv[2] ?? 'quick';
if (mode !== 'quick' && mode !== 'full') {
  console.log(JSON.stringify({ ok: false, error: 'Use quick or full mode' }));
  process.exit(1);
}
const tmp = mkdtempSync(join(tmpdir(), 'pricing-assessment-'));
const checks = {};
const golden = runGoldenPack();
checks.golden = { status: golden.ok ? 'passed' : 'failed', ...golden };

function run(name, command, args, inspect, env = process.env, cwd = process.cwd()) {
  const child = spawnSync(command, args, { cwd, env, encoding: 'utf8', timeout: 180_000, maxBuffer: 8 * 1024 * 1024 });
  let details = {};
  let error = child.error?.message;
  if (!error && child.status !== 0) error = (child.stderr || child.stdout || 'Process failed').trim().slice(-2500);
  try {
    if (inspect) details = inspect(child.stdout ?? '');
  } catch (failure) {
    error ??= failure.message;
  }
  checks[name] = { status: error ? 'failed' : 'passed', ...details, ...(error ? { error } : {}) };
  console.error(`${checks[name].status.toUpperCase()} ${name}`);
}

try {
  const full = mode === 'full';
  const dbConfigured = Boolean(process.env.TEST_DATABASE_URL);
  if (full) {
    run('composeConfig', 'docker', ['compose', 'config', '--quiet']);
    if (checks.composeConfig.status === 'passed') run('composeStartup', 'docker', ['compose', 'up', '--no-build', '--wait']);
    else checks.composeStartup = { status: 'skipped', reason: 'Compose configuration failed' };
  }
  run('typecheck', process.execPath, [
  'node_modules/typescript/bin/tsc',
  '--noEmit'
  ]);

  run('applicationBuild', process.execPath, [
  'node_modules/typescript/bin/tsc',
  '-p',
  'tsconfig.build.json'
  ]);
  const reportPath = join(tmp, 'vitest.json');
  const local = !full || !dbConfigured;
  run('automatedTests', process.execPath, ['node_modules/vitest/vitest.mjs', 'run',
    ...(local ? ['--exclude=**/*.integration.test.ts'] : []),
    '--reporter=json', `--outputFile=${reportPath}`], () => {
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    if (report.numPendingTests || !report.numTotalTests) throw new Error('Unexpected skipped or missing tests');
    const tests = report.testResults.flatMap((file) => file.assertionResults);
    const requirePass = (pattern) => {
      if (!tests.some(({ title, status }) => status === 'passed' && pattern.test(title))) {
        throw new Error(`Missing passing evidence for ${pattern}`);
      }
    };
    requirePass(/2,100 reproducible random/);
    requirePass(/1,000 runs/);
    requirePass(/2,000 seeded quotes/);
    requirePass(/250 seeded complete rule cases/);
    if (!local) requirePass(/replays 200 historical quotes/);
    return {
      passed: report.numPassedTests, failed: report.numFailedTests, skipped: report.numPendingTests,
      postgres: !local,
      negativeCheckerTests: tests.filter((test) => test.status === 'passed'
        && test.ancestorTitles.includes('independent checker detects intentional corruption')).length,
    };
  });
  if (full && !dbConfigured) {
    checks.postgres = { status: 'failed', error: 'Set TEST_DATABASE_URL for the required PostgreSQL integration tests' };
  }
  if (!full) {
    checks.postgres = { status: 'skipped', reason: 'Quick mode excludes PostgreSQL integration tests' };
    checks.distributed = { status: 'skipped', reason: 'Quick mode excludes Docker replica verification' };
  } else if (checks.composeStartup.status === 'passed') {
    run('distributed', process.execPath, ['harness/compose-replicas.mjs'], (stdout) => {
      const observations = stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
      const publication = observations.find(({ name }) => name === 'publication');
      const redemption = observations.filter(({ name }) => name === 'redemption');
      if (!publication?.independentChecks || publication.exactReplays !== 200 || redemption.length !== 3
        || redemption.some((round) => !round.independentChecks)
        || !observations.some(({ name, postgres }) => name === 'restart-recovery' && postgres)) {
        throw new Error('Incomplete distributed invariant evidence');
      }
      return { observations };
    }, { ...process.env, ASSESSMENT_CHECK: '1' });
  } else {
    checks.distributed = { status: 'skipped', reason: 'Compose startup failed' };
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

const ok = Object.values(checks).every(({ status }) => status === 'passed' || (mode === 'quick' && status === 'skipped'));
console.log(JSON.stringify({ mode, ok, checks }, null, 2));
process.exitCode = ok ? 0 : 1;

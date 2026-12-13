import deadline from '../tests/deadline.js';
import { readPlan } from './ciContract.mjs';
import { startJobTrace } from './ciRuntimeTrace.mjs';
import { assertExactPartition } from './ciAssignments.mjs';
import { readCaptureGroups, readPoolSubjects } from './ciInventory.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { runBudget, readShardTimings, formatReport } from './ciTimings.mjs';
import timing from '../tests/unitTimings.js';
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * Runs one `tests (k)` job of the plan `ciPlan.mjs` packed. Phases run one after another
 * so exactly one worker pool owns the runner at a time: the engine-core pool, then the CLI
 * core pool, then each capture group alone (a capture render fans out across every core).
 */
export const jobPhases = (job, k, timingsDir, listDir, fixtureDir) => {
  const phase = (slot, runner, args, env) => ({
    slot,
    args: [runner, ...args],
    env: {
      ...env,
      ASHFOX_FIXTURE_CACHE_DIR: fixtureDir,
      ASHFOX_TEST_SLOT: slot,
      ASHFOX_TEST_TIMINGS_OUT: path.join(timingsDir, `${slot}.json`),
    },
  });
  const subjects = readPoolSubjects();
  const isSubject = (file) => subjects.has(path.basename(file));
  const listed = (kind, runner, args, files) => ({
    ...phase(`tests-${k}-${kind}`, runner, args, {
      ASHFOX_TEST_FILES: path.join(listDir, `tests-${k}-${kind}.json`),
    }),
    files,
  });
  const isolated = (file, index) => {
    const entry = listed('pool-' + index, 'apps/cli/run.js', ['default'], [file]);
    const dir = path.join(listDir, entry.slot);
    return {
      ...entry,
      scratch: dir,
      env: {
        ...entry.env,
        TMPDIR: dir,
        TEMP: dir,
        TMP: dir,
        ASHFOX_FIXTURE_CACHE_DIR: path.join(dir, 'fixtures'),
      },
    };
  };
  const core = job.cli.filter((file) => !isSubject(file));
  return [
    ...(job.engine.length ? [listed('engine', 'packages/engine-core/run.js', [], job.engine)] : []),
    ...(core.length ? [listed('cli', 'apps/cli/run.js', ['default'], core)] : []),
    ...job.cli.filter(isSubject).map(isolated),
    ...job.capture.map((group) =>
      phase(`tests-${k}-capture-${group}`, 'apps/cli/run.js', ['capture'], {
        ASHFOX_CAPTURE_GROUP: group,
      }),
    ),
  ];
};

export const runPhase = ({ slot, args, env, limit }) =>
  new Promise((resolve) => {
    const { ASHFOX_TEST_SHARD: _shard, ASHFOX_TEST_FILES: _files, ...base } = process.env;
    const started = Date.now();
    console.log(`::group::${slot}`);
    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      detached: deadline.detached,
      env: { ...base, ...deadline.groupEnv, ASHFOX_CLI_PREBUILT: '1', ...env },
      stdio: 'inherit',
    });
    deadline.supervise(child, env.ASHFOX_CAPTURE_GROUP || slot, limit, (error) =>
      resolve({ slot, ok: false, detail: error.message }),
    );
    child.on('error', (error) => resolve({ slot, ok: false, detail: error.message }));
    child.on('close', (code, signal) => {
      console.log('::endgroup::');
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      resolve({
        slot,
        exitCode: code,
        ok: code === 0,
        detail: `exit ${code ?? signal} after ${seconds} s`,
      });
    });
  });

// Sample the whole shard process tree, including concurrent workers and their renderers.
const shardRssKiB = () => {
  const sample = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,rss='], {
    encoding: 'utf8',
  });
  if (sample.status !== 0) return 0;
  const children = new Map();
  for (const row of sample.stdout.trim().split('\n')) {
    const [pid, parent, rss] = row.trim().split(/\s+/).map(Number);
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push({ pid, rss });
  }
  const pending = [...(children.get(process.pid) ?? [])];
  let total = Math.ceil(process.memoryUsage.rss() / 1024);
  while (pending.length) {
    const { pid, rss } = pending.pop();
    if (pid === sample.pid) continue;
    total += rss;
    pending.push(...(children.get(pid) ?? []));
  }
  return total;
};

// A pool subject must never inherit scratch files from an earlier phase or retry.
const runIsolated = async (phase) => {
  if (!phase.scratch) return runPhase(phase);
  rmSync(phase.scratch, { recursive: true, force: true });
  try {
    mkdirSync(phase.env.ASHFOX_FIXTURE_CACHE_DIR, { recursive: true });
    return await runPhase(phase);
  } finally {
    rmSync(phase.scratch, { recursive: true, force: true });
  }
};

const runPhases = async (phases, shard) => {
  let peak = shardRssKiB();
  const timer = setInterval(() => {
    peak = Math.max(peak, shardRssKiB());
  }, 1000);
  const results = [];
  try {
    for (const phase of phases) results.push(await runIsolated(phase));
  } finally {
    clearInterval(timer);
    const rss = peak ? `${Math.ceil(peak / 1024)} MiB` : 'unavailable';
    console.log(`tests (${shard}) sampled peak RSS: ${rss} (process tree, 1 s interval)`);
  }
  return results;
};

export const verifyResults = (phases, records, groups = readCaptureGroups()) => {
  assertExactPartition(
    'execution slots',
    phases.map((p) => p.slot),
    [records.map((r) => r.slot)],
  );
  const bySlot = new Map(records.map((r) => [r.slot, r]));
  for (const phase of phases) {
    const { units, suite } = bySlot.get(phase.slot);
    const group = phase.env.ASHFOX_CAPTURE_GROUP;
    const ids = phase.files ?? ['apps/cli/tests/integration/' + groups[group] + '#' + group];
    if (
      suite !== (phase.args[0] === 'packages/engine-core/run.js' ? 'engine-core' : 'cli') ||
      Object.values(units).some((ms) => !Number.isSafeInteger(ms) || ms < 0)
    )
      throw new Error('Invalid execution evidence for ' + phase.slot);
    assertExactPartition(phase.slot, ids, [Object.keys(units)]);
  }
};

const reportShard = (plan, dir, phases) => {
  const records = readShardTimings(dir);
  if (!records.length) throw new Error('Missing planned test timings');
  verifyResults(phases, records);
  if (plan.tier !== 'standard') return;
  const manifest = timing.readTimingManifest(process.env.ASHFOX_CI_TIMINGS);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatReport(records, plan.jobs, manifest));
  runBudget(records, {
    eventName: plan.event,
    cases: plan.budgets.cases,
    changedFiles: plan.scope.changedFiles ?? [],
    manifest,
  });
};

// Concurrent heavy files can exceed the cold estimate (run 49049408560).
// Allow 50% extra wall time only for standard file execution. Packing and
// timing reports still use the original case budgets, even when a worker finishes.
export const phaseLimits = (phase, plan) => {
  const ids = phase.files ?? ['#' + phase.env.ASHFOX_CAPTURE_GROUP];
  const factor = phase.files && plan.tier === 'standard' ? 1.5 : 1;
  return ids.map((id) => {
    const ms = plan.budgets.cases[id];
    if (!Number.isSafeInteger(ms) || ms <= 0) throw new Error('Missing case limit for ' + id);
    return [id, Math.ceil(ms * factor)];
  });
};

const writePhaseInputs = (phases, plan, listDir) => {
  for (const phase of phases) {
    if (plan.cold) phase.env.ASHFOX_CI_TIMINGS = path.join(ROOT, timing.TIMING_MANIFEST);
    const limits = phaseLimits(phase, plan);
    phase.env.ASHFOX_CASE_LIMITS = path.join(listDir, phase.slot + '.limits.json');
    writeFileSync(phase.env.ASHFOX_CASE_LIMITS, JSON.stringify(Object.fromEntries(limits)));
    // Keep the phase backstop inclusive of startup and shutdown. Workers
    // enforce individual execution deadlines between start and done.
    phase.limit = limits.reduce((total, [, ms]) => total + ms, 0);
    if (phase.files) writeFileSync(phase.env.ASHFOX_TEST_FILES, JSON.stringify(phase.files));
  }
};

const main = async () => {
  const { SHARD, RUNNER_TEMP, ASHFOX_CI_PLAN } = process.env;
  if (process.argv.length !== 2 || !ASHFOX_CI_PLAN || !RUNNER_TEMP || !/^\d+$/.test(SHARD))
    throw new Error('Missing planned test environment');
  const options = {
    plan: ASHFOX_CI_PLAN,
    job: Number(SHARD),
    timingsDir: path.join(RUNNER_TEMP, 'ashfox-timings'),
  };
  const plan = readPlan(options.plan);
  const job = plan.jobs[options.job - 1];
  if (!job) throw new Error(`${options.plan}: no tests job ${options.job}`);
  // Outside the timings dir: `ciTimings.mjs` reads every JSON file under it as a record.
  const listDir = path.join(path.dirname(path.resolve(options.timingsDir)), 'ashfox-test-lists');
  mkdirSync(listDir, { recursive: true });
  // Same-job fixture sharing (engine-core tests/support/fixturecache.ts): emptied here so a
  // fixture is compiled inside this job's measured units and never carried in from elsewhere.
  const fixtureDir = path.join(path.dirname(listDir), 'ashfox-fixture-cache');
  rmSync(fixtureDir, { recursive: true, force: true });
  mkdirSync(fixtureDir, { recursive: true });
  // Every phase runs even after a failure, so one red run reports each failing unit.
  const phases = jobPhases(job, options.job, options.timingsDir, listDir, fixtureDir);
  for (const phase of phases)
    phase.env.ASHFOX_CLI_REQUIRED = plan.matrix.include[options.job - 1].cli ? '1' : '0';
  writePhaseInputs(phases, plan, listDir);
  const prHeadSha = process.env.ASHFOX_TRACE_PR_HEAD;
  const finishTrace =
    prHeadSha &&
    startJobTrace(
      plan.jobs,
      options.job,
      phases,
      path.join(path.dirname(listDir), 'ashfox-runtime-trace'),
      prHeadSha,
    );
  const results = await runPhases(phases, options.job);
  for (const result of results) {
    console.log(`${result.ok ? 'ok  ' : 'FAIL'} ${result.slot} (${result.detail})`);
  }
  if (finishTrace) finishTrace(results);
  reportShard(plan, options.timingsDir, phases);
  if (results.some((result) => !result.ok)) process.exitCode = 1;
};

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

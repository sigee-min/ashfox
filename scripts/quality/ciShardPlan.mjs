import { assertTestBudget, assertTestTimeout } from './ciTestBudget.mjs';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALL_CI_FLAGS, classifyChangedFiles } from './classifyCiChanges.mjs';
import shared from '../shared/index.js';
import unitTimings from '../tests/unitTimings.js';
import { ALWAYS_UNIT_BUDGET, selectTestUnits } from './ciTestClosure.mjs';
import { assertWorkflowGuards, jobBlocks } from './ciWorkflow.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WORKFLOW_PATH = '.github/workflows/ci.yml';

// The workflow matrix and the timing profile must match this plan.
export const CI_PLAN = Object.freeze({
  testJobs: 3,
  runnerCpus: 4,
  maxSpreadPercent: 15,
});

/** Every check record a run lists, in workflow order; the control steps live inside these. */
export const CHECK_RECORDS = Object.freeze([
  'prepare',
  'products',
  ...Array.from({ length: CI_PLAN.testJobs }, (_, index) => `tests (${index + 1})`),
  'quality',
]);

const CAPTURE_GROUPS_PATH = 'apps/cli/tests/integration/captureGroups.json';
const CAPTURE_DIR = 'apps/cli/tests/integration';
const CLI_RUNNER_PATH = 'apps/cli/run.js';
const VOLATILE_UNITS_PATH = 'config/ci-test-volatile.json';

/** Quality jobs a required gate may accept as `skipped`, keyed by the track that skips them. */
const QUALITY_TRACK_JOBS = Object.freeze({ products: ['products'] });

/** `{ group: file }` from the capture group map; each group runs one capture file. */
export const readCaptureGroups = (root = ROOT) =>
  JSON.parse(readFileSync(path.join(root, CAPTURE_GROUPS_PATH), 'utf8'));

/** CLI files whose subject is the parallel asset-build pool; one full-CPU phase per file. */
export const readPoolSubjects = (root = ROOT) => {
  const source = readFileSync(path.join(root, CLI_RUNNER_PATH), 'utf8');
  const match = /POOL_SUBJECT_TESTS = new Set\(\[([^\]]+)\]\)/.exec(source);
  if (!match) throw new Error(`${CLI_RUNNER_PATH} must declare POOL_SUBJECT_TESTS`);
  return new Set([...match[1].matchAll(/'([^']+)'/g)].map((entry) => entry[1]));
};

/** Planner unit keys flagged for variance isolation by measured CI runs. */
export const readVolatileUnits = (root = ROOT) => {
  const keys = JSON.parse(readFileSync(path.join(root, VOLATILE_UNITS_PATH), 'utf8'));
  if (
    !Array.isArray(keys) ||
    keys.some((key) => typeof key !== 'string' || !/^(engine|cli|capture):.+$/.test(key)) ||
    new Set(keys).size !== keys.length
  ) {
    throw new Error(`${VOLATILE_UNITS_PATH}: expected unique kind:id unit keys`);
  }
  return new Set(keys);
};

/** Job ids the `quality` gate may accept as skipped for these flags. */
export const qualitySkippableJobs = (flags) =>
  Object.entries(QUALITY_TRACK_JOBS).flatMap(([track, jobs]) => (flags[track] ? [] : jobs));

/** Throws unless the shard lists cover `all` exactly once, with no unassigned or extra file. */
export const assertExactPartition = (label, all, shards) => {
  const owner = new Map();
  shards.forEach((files, index) => {
    for (const file of files) {
      if (owner.has(file)) {
        throw new Error(`${label}: ${file} runs in shards ${owner.get(file)} and ${index + 1}`);
      }
      owner.set(file, index + 1);
    }
  });
  const expected = new Set(all);
  const unassigned = all.filter((file) => !owner.has(file));
  const extra = [...owner.keys()].filter((file) => !expected.has(file));
  if (unassigned.length || extra.length || expected.size !== all.length) {
    throw new Error(
      `${label}: shard partition mismatch; unassigned=[${unassigned.join(', ')}] ` +
        `extra=[${extra.join(', ')}] duplicates in full list=${all.length - expected.size}`,
    );
  }
  return all.length;
};

/**
 * Every unit is weighted by its estimate plus median absolute deviation. Pooled
 * engine-core and CLI core files occupy one of `runnerCpus` workers, so they cost ms/cpus;
 * a capture group runs alone and fans its render out across every core, so it costs its ms.
 * A unit without a measured timing fails the plan: seed it from a measured run instead.
 */
export const buildTestUnits = (lists, manifest, captureGroups, poolSubjects, plan = CI_PLAN) => {
  const missing = [];
  const measured = (suite, key) => {
    const ms = manifest.suites[suite]?.[key];
    if (typeof ms !== 'number') missing.push(`${suite}:${key}`);
    return (ms ?? 0) + (manifest.history?.[suite]?.[key]?.mad ?? 0);
  };
  const units = [
    ...lists.engine.map((file) => ({
      kind: 'engine',
      id: file,
      cost: measured('engine-core', file) / plan.runnerCpus,
      exclusive: false,
    })),
    ...lists.cli.map((file) => ({
      kind: 'cli',
      id: file,
      cost: measured('cli', file) / (poolSubjects.has(path.basename(file)) ? 1 : plan.runnerCpus),
      exclusive: poolSubjects.has(path.basename(file)),
    })),
    ...Object.entries(captureGroups).map(([group, file]) => ({
      kind: 'capture',
      id: group,
      cost: measured('cli', `${CAPTURE_DIR}/${file}#${group}`),
      exclusive: false,
    })),
  ];
  if (missing.length) {
    throw new Error(
      `${unitTimings.TIMING_MANIFEST}: no measured timing for [${missing.join(', ')}]; ` +
        'seed each unit from a measured run (`ciTimings.mjs merge <timings-dir>`) before planning',
    );
  }
  return units;
};

export const spreadPercent = (loads) => {
  const max = Math.max(...loads);
  return max > 0 ? ((max - Math.min(...loads)) / max) * 100 : 0;
};

const TRACK_OF_KIND = Object.freeze({ engine: 'engine', cli: 'cli', capture: 'cli' });

const unitKey = (unit) => `${unit.kind}:${unit.id}`;

const assertKnownVolatile = (units, volatileUnits) => {
  const known = new Set(units.map(unitKey));
  const unknown = [...volatileUnits].filter((key) => !known.has(key));
  if (unknown.length)
    throw new Error(`${VOLATILE_UNITS_PATH}: unknown units [${unknown.join(', ')}]`);
};

// A volatile round spreads outliers across distinct runners. Pool subjects own
// sequential phases, so any number can share a runner without oversubscription.
const place = (buckets, { unit, weight }) => {
  const target = buckets.reduce((a, b) => (a.load <= b.load ? a : b));
  target.load += weight;
  target.items.push(unit);
  return target;
};

// ci.yml pins site and docs to shards 1 and 2. Reserve their whole delivery
// steps before placing even the first volatile unit.
const deliveryLoads = (flags, plan) => {
  const timings = plan.delivery ?? unitTimings.readTimingManifest().suites.delivery;
  return ['site', 'docs'].map((track) => {
    if (!flags[track]) return 0;
    const ms = timings?.[`.github/actions/ci-delivery/action.yml#${track}`];
    if (!Number.isFinite(ms) || ms <= 0) throw new Error(`Missing delivery timing for ${track}`);
    return ms;
  });
};

const packConstrained = (units, volatileUnits, total, loads) => {
  if (!Number.isInteger(total) || total < 1) throw new Error('Expected at least one test shard.');
  const buckets = Array.from({ length: total }, (_, i) => ({ load: loads[i] ?? 0, items: [] }));
  const ordered = units
    .map((unit) => ({ unit, weight: Math.max(1, unit.cost) }))
    .sort((a, b) => b.weight - a.weight || shared.compareText(unitKey(a.unit), unitKey(b.unit)));
  const flagged = ordered.filter(({ unit }) => volatileUnits.has(unitKey(unit)));
  let available = new Set(buckets);
  for (const entry of flagged) {
    if (!available.size) available = new Set(buckets);
    available.delete(place([...available], entry));
  }
  for (const entry of ordered) {
    if (!volatileUnits.has(unitKey(entry.unit))) place(buckets, entry);
  }
  return buckets;
};

/** Round-robin the volatile units first, then LPT-pack the affected tracks. */
export const packTestJobs = (units, flags, volatileUnits, plan = CI_PLAN, affected = units) => {
  assertKnownVolatile(units, volatileUnits);
  const selected = affected.filter((unit) => flags[TRACK_OF_KIND[unit.kind]]);
  const loads = deliveryLoads(flags, plan);
  const buckets = packConstrained(selected, volatileUnits, plan.testJobs, loads);
  assertTestBudget(buckets, plan.runnerCpus);
  return buckets.map(({ load, items }) => {
    const job = { load: Math.round(load), engine: [], cli: [], capture: [] };
    for (const unit of items) job[unit.kind].push(unit.id);
    for (const kind of ['engine', 'cli', 'capture']) job[kind].sort();
    return job;
  });
};

const matrixValues = (id, text) => {
  if (!/^ {4}strategy:/m.test(text)) return null;
  const inline = /^ {6}matrix:\n {8}shard: \[([^\]]*)\]\n(?! {8})/m.exec(text);
  if (!inline) {
    throw new Error(`${WORKFLOW_PATH} ${id}: the check-record guard expands only inline matrices`);
  }
  return inline[1]
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
};

/**
 * Check records each run exposes, with matrices expanded, exactly as GitHub reports them: a job
 * whose `if` excludes the event still records a skipped check, so every job counts on every
 * event (run 48506211446 listed the main-only `ci-timings` on a PR).
 */
export const workflowCheckRecords = (workflow) =>
  jobBlocks(workflow).flatMap(({ id, text }) => {
    const values = matrixValues(id, text);
    return values ? values.map((value) => `${id} (${value})`) : [id];
  });

/** Fails CI unless the workflow lists exactly `CHECK_RECORDS` on every event. */
export const assertCheckRecords = (workflow, expected = CHECK_RECORDS) => {
  if (/^ {4}uses:/m.test(workflow)) {
    throw new Error(`${WORKFLOW_PATH}: reusable-workflow test jobs are retired`);
  }
  const records = workflowCheckRecords(workflow);
  if (records.join('|') !== expected.join('|')) {
    throw new Error(
      `${WORKFLOW_PATH}: check records [${records.join(', ')}] must be exactly ` +
        `[${expected.join(', ')}] (${expected.length} records)`,
    );
  }
  return records;
};

const runList = (runner, args, env = {}) => {
  const { ASHFOX_TEST_FILES: _files, ASHFOX_TEST_SHARD: _shard, ...base } = process.env;
  const result = spawnSync(process.execPath, [runner, ...args, '--list'], {
    cwd: ROOT,
    env: { ...base, ...env },
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(
      `${path.basename(path.dirname(runner))} --list ${args.join(' ')} failed:\n${result.stderr}`,
    );
  }
  return JSON.parse(result.stdout);
};

const ENGINE_RUNNER = path.join(ROOT, 'packages/engine-core/run.js');
const CLI_RUNNER = path.join(ROOT, CLI_RUNNER_PATH);

/** Unsharded unit lists straight from the runners, plus the capture group self-check. */
const discoverUnits = (captureGroups) => {
  const capture = runList(CLI_RUNNER, ['capture'], { ASHFOX_CAPTURE_GROUP: '' });
  const groups = Object.keys(captureGroups);
  if (capture.length === 0 || groups.length === 0) {
    throw new Error(`capture: expected capture files and groups, got ${capture.length} files`);
  }
  const covered = new Set();
  for (const group of groups) {
    const selected = runList(CLI_RUNNER, ['capture'], { ASHFOX_CAPTURE_GROUP: group });
    if (selected.length !== 1 || !capture.includes(selected[0])) {
      throw new Error(
        `capture: group "${group}" selected [${selected.join(', ')}]; expected 1 discovered capture file`,
      );
    }
    covered.add(selected[0]);
  }
  const uncovered = capture.filter((file) => !covered.has(file));
  if (uncovered.length)
    throw new Error(`capture: uncovered capture files [${uncovered.join(', ')}]`);
  return { engine: runList(ENGINE_RUNNER, []), cli: runList(CLI_RUNNER, ['core']) };
};

/**
 * Union-equals-unsharded proof: the packed jobs cover every unit exactly once, and each
 * runner selects exactly its job's listed files when handed them through ASHFOX_TEST_FILES.
 */
const verifyJobCoverage = (lists, captureGroups, jobs) => {
  assertExactPartition(
    'engine-core',
    lists.engine,
    jobs.map((job) => job.engine),
  );
  assertExactPartition(
    'CLI core',
    lists.cli,
    jobs.map((job) => job.cli),
  );
  assertExactPartition(
    'capture',
    Object.keys(captureGroups),
    jobs.map((job) => job.capture),
  );
  const scratch = mkdtempSync(path.join(tmpdir(), 'ashfox-ci-plan-'));
  try {
    jobs.forEach((job, index) => {
      for (const { kind, runner, args } of [
        { kind: 'engine', runner: ENGINE_RUNNER, args: [] },
        { kind: 'cli', runner: CLI_RUNNER, args: ['core'] },
      ]) {
        if (job[kind].length === 0) continue;
        const listFile = path.join(scratch, `${index + 1}-${kind}.json`);
        writeFileSync(listFile, JSON.stringify(job[kind]));
        const selected = runList(runner, args, { ASHFOX_TEST_FILES: listFile });
        assertExactPartition(`tests (${index + 1}) ${kind}`, job[kind], [selected]);
      }
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

const FLAG_KEYS = Object.freeze(['engine', 'cli', 'products', 'site', 'sound']);

export const parseFlags = (raw) => {
  const flags = {};
  for (const pair of raw.split(',').filter(Boolean)) {
    const [key, value] = pair.split('=');
    if (!FLAG_KEYS.includes(key) || !['true', 'false'].includes(value)) {
      throw new Error(`Invalid CI flag "${pair}"; expected <${FLAG_KEYS.join('|')}>=true|false`);
    }
    flags[key] = value === 'true';
  }
  const missing = FLAG_KEYS.filter((key) => !(key in flags));
  if (missing.length) throw new Error(`Missing CI flags: ${missing.join(', ')}`);
  return flags;
};

export const formatPlanOutput = (flags, jobs) => {
  const lines = jobs.map(
    (job, index) =>
      `test_${index + 1}_run=${job.engine.length + job.cli.length + job.capture.length > 0}`,
  );
  lines.push(`test_count=${jobs.length}`);
  lines.push(`quality_skippable=${JSON.stringify(qualitySkippableJobs(flags))}`);
  return `${lines.join('\n')}\n`;
};

/** The full plan (every track affected) must balance; a partial diff only reports. */
export const assertBalanced = (jobs, plan = CI_PLAN) => {
  const spread = spreadPercent(jobs.map((job) => job.load));
  if (spread > plan.maxSpreadPercent) {
    throw new Error(
      `LPT spread ${spread.toFixed(1)}% exceeds ${plan.maxSpreadPercent}% over loads ` +
        `[${jobs.map((job) => job.load).join(', ')}] ms`,
    );
  }
  return spread;
};

export const readChangedFiles = (eventName, raw) => {
  if (eventName !== 'pull_request') return null;
  try {
    const files = JSON.parse(raw);
    return Array.isArray(files) &&
      files.length &&
      files.every((file) => typeof file === 'string' && file.length > 0)
      ? files
      : null;
  } catch {
    return null;
  }
};

export const planAffectedJobs = (
  units,
  flags,
  volatileUnits,
  changedFiles,
  captureGroups,
  closureIndex,
  plan = CI_PLAN,
  traceEngine = false,
) => {
  const selection = selectTestUnits(units, changedFiles, captureGroups, closureIndex);
  // The workflow passes site in --flags and exposes docs only via the classifier.
  const eligibleFlags =
    changedFiles === null
      ? ALL_CI_FLAGS
      : {
          ...flags,
          engine: traceEngine || flags.engine,
          docs: classifyChangedFiles(changedFiles).docs,
        };
  // Trace every engine unit once without widening CLI or capture selection.
  const affected = traceEngine
    ? [
        ...units.filter((unit) => unit.kind === 'engine'),
        ...selection.selectedUnits.filter((unit) => unit.kind !== 'engine'),
      ]
    : selection.selectedUnits;
  const jobs = packTestJobs(units, eligibleFlags, volatileUnits, plan, affected);
  for (const kind of Object.keys(TRACK_OF_KIND)) {
    const expected = affected
      .filter((unit) => unit.kind === kind && eligibleFlags[TRACK_OF_KIND[kind]])
      .map((unit) => unit.id);
    assertExactPartition(
      kind,
      expected,
      jobs.map((job) => job[kind]),
    );
    selection.selectedByKind[kind] = expected.length;
  }
  const { selectedUnits: _selectedUnits, ...summary } = selection;
  return { jobs, summary };
};

const parseArgs = (argv) => {
  const options = { eventName: '', flags: '', githubOutput: '', planOut: '', timings: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--event') options.eventName = argv[++i] ?? '';
    else if (arg === '--flags') options.flags = argv[++i] ?? '';
    else if (arg === '--github-output') options.githubOutput = argv[++i] ?? '';
    else if (arg === '--plan-out') options.planOut = argv[++i] ?? '';
    else if (arg === '--timings') options.timings = argv[++i] ?? '';
    else throw new Error(`Unexpected argument: ${arg}`);
  }
  if (!options.eventName) throw new Error('--event is required');
  return options;
};

const main = () => {
  const options = parseArgs(process.argv.slice(2));
  const flags = parseFlags(options.flags);
  const workflow = readFileSync(path.join(ROOT, WORKFLOW_PATH), 'utf8');
  const records = assertCheckRecords(workflow);
  assertTestTimeout(workflow);
  const families = assertWorkflowGuards(workflow);
  const captureGroups = readCaptureGroups();
  const lists = discoverUnits(captureGroups);
  const manifest = unitTimings.readTimingManifest(options.timings || undefined);
  const planConfig = { ...CI_PLAN, delivery: manifest.suites.delivery ?? {} };
  const units = buildTestUnits(lists, manifest, captureGroups, readPoolSubjects());
  const volatileUnits = readVolatileUnits();
  const full = packTestJobs(units, ALL_CI_FLAGS, volatileUnits, planConfig);
  verifyJobCoverage(lists, captureGroups, full);
  const fullSpread = assertBalanced(full);
  const changedFiles = readChangedFiles(options.eventName, process.env.ASHFOX_CI_CHANGED_FILES);
  const { jobs, summary } = planAffectedJobs(
    units,
    flags,
    volatileUnits,
    changedFiles,
    captureGroups,
    undefined,
    planConfig,
    process.env.ASHFOX_CI_TRACE_ENGINE === 'true',
  );
  for (const [kind, cap] of Object.entries(ALWAYS_UNIT_BUDGET)) {
    if (summary.alwaysCounts[kind] > cap)
      throw new Error(`${kind} always count ${summary.alwaysCounts[kind]} exceeds ratchet ${cap}`);
  }
  const plan = {
    checkRecords: records,
    spread: Number(fullSpread.toFixed(2)),
    selection: summary,
    jobs,
  };
  if (options.planOut) {
    mkdirSync(path.dirname(options.planOut), { recursive: true });
    writeFileSync(options.planOut, `${JSON.stringify(plan, null, 2)}\n`);
  }
  const patterns = Object.fromEntries(
    Object.entries(families).map(([family, pattern]) => [family, pattern.source]),
  );
  const output = formatPlanOutput(flags, jobs) + `cache_families=${JSON.stringify(patterns)}\n`;
  if (options.githubOutput) appendFileSync(options.githubOutput, output, 'utf8');
  console.log(
    `Coverage ok: engine-core ${lists.engine.length} files, CLI core ${lists.cli.length} files, ` +
      `capture ${Object.keys(captureGroups).length} groups over ${CI_PLAN.testJobs} tests jobs; ` +
      `full LPT loads [${full.map((job) => (job.load / 1000).toFixed(1)).join(', ')}] s, ` +
      `spread ${fullSpread.toFixed(1)}%; ${records.length} check records per run`,
  );
  console.log(
    `Closure: ${summary.closureMs} ms; selected ${JSON.stringify(summary.selectedByKind)} of ${JSON.stringify(summary.totalByKind)}; always ${JSON.stringify(summary.alwaysCounts)}`,
  );
  process.stdout.write(output);
};

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) main();

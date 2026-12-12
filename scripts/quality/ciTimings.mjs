import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import unitTimings from '../tests/unitTimings.js';
import { CI_PLAN, spreadPercent } from './ciTestBudget.mjs';

const { TIMING_MANIFEST, readTimingManifest } = unitTimings;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Straggler rule (#516): target 90 s, block at over 120 s when attributable. */
export const UNIT_BUDGET_MS = Object.freeze({ target: 90_000, block: 120_000 });

// Fixed bands from the tracked cold profile. Never derive a deadline from live
// telemetry, retries, or user-provided runner options.
export const executionBudgets = (tier) => {
  const { suites } = readTimingManifest();
  const cases = {};
  for (const suite of ['engine-core', 'cli']) {
    for (const [file, seed] of Object.entries(suites[suite])) {
      const id = file.includes('#') ? file.slice(file.indexOf('#')) : file;
      cases[id] =
        tier === 'nightly'
          ? 900000
          : seed <= 1000
            ? 9000
            : seed <= 10000
              ? 45000
              : UNIT_BUDGET_MS.block;
    }
  }
  return { ...UNIT_BUDGET_MS, cases, delivery: 9000 };
};

const USAGE = [
  'Usage: node scripts/quality/ciTimings.mjs <command>',
  '  budget <timings-dir|record.json...>          check units using ASHFOX_CI_EVENT and ASHFOX_CI_CHANGED_FILES',
  '  merge <timings-dir> [--base <f>] [--out <f>] refresh the timing manifest from main shard timings',
  '  overlay <telemetry.json> --out <file>        overlay cached telemetry onto tracked seed timings',
  '  report <timings-dir> --plan <file>           predictions, per-unit deviations, test wall and CPU',
].join('\n');

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

// A failed-jobs rerun replaces only some shards. Read the newest attempt for each shard.
export const readShardTimings = (dir) => {
  if (!existsSync(dir)) return [];
  const newest = new Map();
  const superseded = new Set();
  for (const name of readdirSync(dir)) {
    const match = /^timings-tests-(\d+)-a(\d+)$/.exec(name);
    if (!match) continue;
    const previous = newest.get(match[1]);
    const attempt = Number(match[2]);
    if (previous && previous.attempt > attempt) superseded.add(name);
    else {
      if (previous) superseded.add(previous.name);
      newest.set(match[1], { name, attempt });
    }
  }
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.json') && !superseded.has(name.split(path.sep)[0]))
    .sort()
    .map((name) => readJson(path.join(dir, name)));
};

const testFile = (unit) => unit.replace(/#.*$/, '');

// Only explicitly unit-owned fixtures count: shared test helpers and product inputs do not.
// The SDK fixture directory is consumed by sdkarmoratomic, not the similarly named sdkarmor.
const OWNED_FIXTURES = new Map([
  [
    'packages/engine-core/tests/project/sdkarmoratomic.test.ts',
    ['packages/engine-core/tests/project/fixtures/sdkarmor/'],
  ],
  [
    'packages/engine-core/tests/program/asset/parser.test.ts',
    ['packages/engine-core/tests/program/asset/parserfixture.ts'],
  ],
]);

const changedUnit = (unit, changedFiles) => {
  const file = testFile(unit);
  if (changedFiles.has(file)) return true;
  return (OWNED_FIXTURES.get(file) ?? []).some((fixture) =>
    fixture.endsWith('/')
      ? changedFiles.values().some((file) => file.startsWith(fixture))
      : changedFiles.has(fixture),
  );
};

const WINDOW = 8;
const validMs = (value) => Number.isFinite(value) && value >= 0;
const profile = [
  process.env.RUNNER_ENVIRONMENT ?? 'local',
  process.env.ImageOS ?? process.platform,
  process.arch,
  availableParallelism(),
  CI_PLAN.runnerCpus,
  CI_PLAN.testJobs,
].join('/');

const summarize = (samples) => {
  const center = unitTimings.median(samples);
  const mad = unitTimings.median(samples.map((ms) => Math.abs(ms - center)));
  return { samples, count: samples.length, mad };
};

const estimatedMs = (seed, { samples, count }) =>
  count < 3
    ? Math.max(seed ?? 0, ...samples)
    : samples.toSorted((a, b) => a - b)[Math.ceil(count * 0.75) - 1];

const observe = (manifest, suite, unit, ms) => {
  if (!validMs(ms)) throw new Error('Invalid timing for ' + unit);
  const prior = manifest.history?.[suite]?.[unit]?.samples ?? [];
  const stats = summarize([...prior, ms].slice(-WINDOW));
  return { stats, value: estimatedMs(manifest.suites[suite]?.[unit], stats) };
};

// Only the successful main aggregate publishes these observations. Each shard
// sees the same prepared base, including the history of units assigned elsewhere.
export const mergeTimings = (manifest, records, exists = (_unit) => true) => {
  const merged = overlayTimings(manifest, manifest, exists);
  const seen = new Set();
  for (const { suite, units, cpus } of records) {
    if (cpus !== undefined && cpus !== availableParallelism()) {
      throw new Error('Incomparable runner CPU count');
    }
    for (const [unit, ms] of Object.entries(units)) {
      if (!exists(testFile(unit))) continue;
      const key = suite + ':' + unit;
      if (seen.has(key)) throw new Error('Duplicate timing for ' + key);
      seen.add(key);
      const { stats, value } = observe(merged, suite, unit, ms);
      (merged.history[suite] ??= {})[unit] = stats;
      (merged.suites[suite] ??= {})[unit] = value;
    }
  }
  return merged;
};

const percent = (value) => `${Math.round(value * 100)}%`;
const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;

/** One line per unit that compiled, loaded or waited on a shared fixture (`fixtures`). */
export const fixtureLines = (record) =>
  Object.entries(record.fixtures ?? {})
    .sort(([, left], [, right]) => right.compileMs + right.waitMs - left.compileMs - left.waitMs)
    .map(
      ([unit, f]) =>
        `fixture ${unit}: compile ${seconds(f.compileMs)} (CPU ${seconds(f.compileCpuMs)}), ` +
        `wait ${seconds(f.waitMs)}, load ${seconds(f.loadMs)} of ${seconds(record.units[unit] ?? 0)}`,
    );

const shardLoads = (records, jobs) => {
  const groups = Map.groupBy(records, ({ slot }) => /^tests-(\d+)-/.exec(slot)?.[1]);
  return [...groups]
    .map(([shard, phases]) => {
      const job = jobs[Number(shard) - 1];
      if (!job) throw new Error('Unknown test shard ' + shard);
      const wall = phases.reduce((sum, phase) => sum + phase.wallMs, 0);
      const busy = phases.reduce((sum, phase) => sum + phase.cpuUtilization * phase.wallMs, 0);
      return { shard, predicted: job.load, wall, cpu: wall ? busy / wall : 0 };
    })
    .sort((a, b) => Number(a.shard) - Number(b.shard));
};

const row = (...cells) => '| ' + cells.join(' | ') + ' |';
const loadLines = (records, jobs, manifest) => {
  const loads = shardLoads(records, jobs);
  const lines = [
    '| Shard | Predicted | Observed test wall | CPU busy |',
    '| --- | --- | --- | --- |',
  ];
  for (const { shard, predicted, wall, cpu } of loads) {
    lines.push(row('tests (' + shard + ')', seconds(predicted), seconds(wall), percent(cpu)));
  }
  if (loads.length === jobs.length) {
    const walls = loads.map(({ wall }) => wall);
    lines.push(
      '',
      'Test wall p50 ' +
        seconds(unitTimings.median(walls)) +
        ', spread ' +
        spreadPercent(walls).toFixed(1) +
        '%',
    );
  }
  lines.push(
    '',
    '<details><summary>Per-unit main history</summary>',
    '',
    '| Unit | Samples | Estimate (ms) | MAD (ms) | Observed (ms) |',
    '| --- | --- | --- | --- | --- |',
  );
  for (const { suite, units } of records) {
    for (const [unit, observed] of Object.entries(units)) {
      const stats = manifest.history[suite]?.[unit];
      lines.push(
        row(
          '`' + unit + '`',
          stats?.count ?? 0,
          manifest.suites[suite][unit],
          stats?.mad ?? 0,
          observed,
        ),
      );
    }
  }
  return [...lines, '', '</details>', ''];
};

export const formatReport = (records, jobs, manifest) => {
  const units = records
    .flatMap((record) => Object.entries(record.units).map(([unit, ms]) => ({ unit, ms })))
    .sort((left, right) => right.ms - left.ms);
  const lines = ['Top 10 slowest units', '| Unit | Duration |', '| --- | --- |'];
  for (const { unit, ms } of units.slice(0, 10)) lines.push(`| \`${unit}\` | ${seconds(ms)} |`);
  lines.push('', ...loadLines(records, jobs, manifest));
  const fixtures = records.flatMap(fixtureLines);
  if (fixtures.length > 0) {
    lines.push('', 'Shared fixture compiles (inside unit wall time)');
    for (const line of fixtures.slice(0, 10)) lines.push(`- ${line}`);
  }
  return `${lines.join('\n')}\n`;
};

const budgetContext = ({ eventName, changedFiles, manifest }) => {
  if (eventName !== 'pull_request' && eventName !== 'push') {
    throw new Error('Unit budget requires ASHFOX_CI_EVENT (pull_request or push)');
  }
  if (
    eventName === 'pull_request' &&
    (!Array.isArray(changedFiles) || changedFiles.some((file) => typeof file !== 'string' || !file))
  ) {
    throw new Error('PR unit budget requires the classifier changed-file list');
  }
  return {
    eventName,
    changedFiles: new Set(eventName === 'pull_request' ? changedFiles : []),
    manifest,
  };
};

const budgetDiagnostic = (suite, unit, ms, context) => {
  const seed = context.manifest.suites[suite]?.[unit];
  const main = context.eventName === 'push';
  const estimate = main ? observe(context.manifest, suite, unit, ms).value : ms;
  const blocked =
    estimate > UNIT_BUDGET_MS.block && (main || changedUnit(unit, context.changedFiles));
  if (!blocked && ms <= UNIT_BUDGET_MS.target) return null;
  const over = ms > UNIT_BUDGET_MS.block || blocked;
  const details = [
    `seed ${seed === undefined ? 'unavailable' : seconds(seed)}`,
    ...(main ? [`updated estimate ${seconds(estimate)}`] : []),
    over ? `limit ${UNIT_BUDGET_MS.block / 1000} s` : `target ${UNIT_BUDGET_MS.target / 1000} s`,
    ...(!main && over && !blocked ? ['untouched by PR'] : []),
  ];
  const severity = blocked ? 'error' : 'warning';
  const title = over ? 'Test unit over budget' : 'Slow test unit';
  return {
    blocked,
    line: `::${severity} title=${title}::${unit} took ${seconds(ms)} (${details.join(', ')})`,
  };
};

/** Visit every record before failing, so a blocked record cannot hide later units (#522). */
export const runBudget = (records, inputs, log = console.log) => {
  const context = budgetContext(inputs);
  let blockedTotal = 0;
  for (const record of records) {
    for (const line of fixtureLines(record)) log(line);
    let blocked = 0;
    const units = Object.entries(record.units ?? {});
    for (const [unit, ms] of units) {
      const diagnostic = budgetDiagnostic(record.suite, unit, ms, context);
      if (!diagnostic) continue;
      log(diagnostic.line);
      blocked += Number(diagnostic.blocked);
    }
    if (blocked === 0) {
      log(`unit budget ok: ${units.length} units in ${record.slot}`);
    }
    blockedTotal += blocked;
  }
  if (blockedTotal > 0) {
    throw new Error(`${blockedTotal} test unit(s) exceed their budget; split them`);
  }
};

const readBudgetRecords = (targets) =>
  targets.flatMap((target) =>
    target.endsWith('.json') ? [readJson(target)] : readShardTimings(target),
  );

const validHistory = (entry) =>
  Array.isArray(entry?.samples) &&
  entry.samples.length > 0 &&
  entry.samples.length <= WINDOW &&
  entry.samples.every(validMs) &&
  entry.count === entry.samples.length &&
  validMs(entry.mad) &&
  Object.keys(entry).length === 3;

// A restored cache can only refine tracked units. A different runner or
// topology starts cold, without counting a seed as a successful observation.
export const overlayTimings = (tracked, telemetry, exists = (_unit) => true) => {
  const suites = {};
  const history = {};
  const comparable = telemetry?.version === 1 && telemetry.profile === profile;
  for (const [suite, base] of Object.entries(tracked.suites)) {
    suites[suite] = {};
    for (const [unit, seed] of Object.entries(base)) {
      if (!exists(testFile(unit)) || !validMs(seed)) continue;
      suites[suite][unit] = seed;
      const entry = comparable && telemetry.history?.[suite]?.[unit];
      if (!validHistory(entry)) continue;
      const stats = summarize(entry.samples);
      (history[suite] ??= {})[unit] = stats;
      suites[suite][unit] = estimatedMs(seed, stats);
    }
  }
  return { version: 1, profile, history, suites };
};

const readOptionalManifest = (file) => {
  if (!file || !existsSync(file)) return null;
  try {
    return readTimingManifest(file);
  } catch {
    return null;
  }
};

const parseFlags = (args) => {
  const flags = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!args[i]?.startsWith('--') || !args[i + 1]) throw new Error(USAGE);
    flags[args[i].slice(2)] = args[i + 1];
  }
  return flags;
};

const writeManifest = (out, manifest) => {
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`);
};

const mergeCommand = (target, flags) => {
  const out = flags.out ?? path.join(ROOT, TIMING_MANIFEST);
  const manifest = readTimingManifest(flags.base ?? path.join(ROOT, TIMING_MANIFEST));
  if (manifest.profile && manifest.profile !== profile)
    throw new Error('Incomparable timing profile');
  const merged = mergeTimings(manifest, readShardTimings(target), (unit) =>
    existsSync(path.join(ROOT, unit)),
  );
  writeManifest(out, merged);
  console.log('Timing manifest refreshed for ' + profile);
};

const main = (argv) => {
  const [command, target, ...rest] = argv;
  if (command === 'budget' && target) {
    return runBudget(readBudgetRecords(argv.slice(1)), {
      eventName: process.env.ASHFOX_CI_EVENT,
      changedFiles: JSON.parse(process.env.ASHFOX_CI_CHANGED_FILES || 'null'),
      // The tests job has already downloaded the overlaid manifest used by the merge command.
      manifest: readTimingManifest(),
    });
  }
  if (command === 'report' && target) {
    const { plan } = parseFlags(rest);
    if (!plan) throw new Error(USAGE);
    return process.stdout.write(
      formatReport(readShardTimings(target), readJson(plan).jobs, readTimingManifest()),
    );
  }
  if (command === 'merge' && target) return mergeCommand(target, parseFlags(rest));
  if (command === 'overlay' && target) {
    const flags = parseFlags(rest);
    if (!flags.out) throw new Error(USAGE);
    const tracked = readTimingManifest(path.join(ROOT, TIMING_MANIFEST));
    const telemetry = readOptionalManifest(target);
    const overlaid = overlayTimings(tracked, telemetry, (unit) =>
      existsSync(path.join(ROOT, unit)),
    );
    writeManifest(flags.out, overlaid);
    const counts = Object.entries(overlaid.suites).map(
      ([suite, units]) => `${suite}=${Object.keys(units).length}`,
    );
    return console.log(
      `timing manifest prepared (${Object.keys(overlaid.history).length ? 'telemetry overlaid' : 'tracked seeds only'}): ${counts.join(', ')}`,
    );
  }
  throw new Error(USAGE);
};

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

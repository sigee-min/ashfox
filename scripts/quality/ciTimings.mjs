import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import unitTimings from '../tests/unitTimings.js';

const { TIMING_MANIFEST, readTimingManifest } = unitTimings;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Straggler rule (#516): a unit should finish within 90 s; one over 120 s blocks merge. */
export const UNIT_BUDGET_MS = Object.freeze({ target: 90_000, block: 120_000 });

/**
 * Two explicit named budget exceptions until #578 brings them under 120 s:
 * - worldz3thorn: cold thornhold_basin compile alone took 157.7 s of a 165.5 s unit.
 * - sdkrealworld2: cold frostspire_basin CLI build took 132.7 s in CI.
 * Each applies to its exact path only; remove both when #578 lands.
 */
export const THORN_BUDGET_EXCEPTION = Object.freeze({
  unit: 'packages/engine-core/tests/program/worldz3thorn.test.ts',
  block: 165_000,
  issue: 'https://github.com/sigee-hub/ashfox/issues/578',
});

export const SDKREALWORLD2_BUDGET_EXCEPTION = Object.freeze({
  unit: 'apps/cli/tests/integration/sdkrealworld2.test.ts',
  block: 140_000,
  issue: 'https://github.com/sigee-hub/ashfox/issues/578',
});

const exceptionFor = (unit) =>
  unit === THORN_BUDGET_EXCEPTION.unit
    ? THORN_BUDGET_EXCEPTION
    : unit === SDKREALWORLD2_BUDGET_EXCEPTION.unit
      ? SDKREALWORLD2_BUDGET_EXCEPTION
      : null;

/** The blocking limit for one unit: 120 s, or a named exception's ceiling for its exact path. */
export const unitBlockMs = (unit, budget = UNIT_BUDGET_MS) =>
  exceptionFor(unit)?.block ?? budget.block;

const USAGE = [
  'Usage: node scripts/quality/ciTimings.mjs <command>',
  '  budget <timings-dir|record.json...>          check every record, then fail if a unit exceeds 120 s',
  '                                               (165 s worldz3thorn, 140 s sdkrealworld2 until #578)',
  '  merge <timings-dir> [--base <f>] [--out <f>] refresh the timing manifest from main shard timings',
  '  overlay <telemetry.json> --out <file>        overlay cached telemetry onto tracked seed timings',
  '  report <timings-dir>                         slowest units, per-shard wall, CPU and spread',
].join('\n');

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

export const readShardTimings = (dir) =>
  (existsSync(dir) ? readdirSync(dir, { recursive: true }) : [])
    .filter((name) => String(name).endsWith('.json'))
    .sort()
    .map((name) => readJson(path.join(dir, String(name))));

/** Units over budget in one shard record: `blocked` fails the job, `slow` only warns. */
export const budgetViolations = (record, budget = UNIT_BUDGET_MS) => {
  const entries = Object.entries(record.units ?? {});
  return {
    blocked: entries.filter(([unit, ms]) => ms > unitBlockMs(unit, budget)),
    slow: entries.filter(([unit, ms]) => ms > budget.target && ms <= unitBlockMs(unit, budget)),
  };
};

/**
 * Folds fresh shard timings into the manifest: a measured unit averages with its previous
 * entry to damp runner noise; an unmeasured unit keeps its entry while `exists(unit)` holds.
 */
export const mergeTimings = (manifest, records, exists = () => true) => {
  const suites = {};
  const measured = {};
  for (const record of records) {
    measured[record.suite] ??= {};
    Object.assign(measured[record.suite], record.units);
  }
  for (const suite of new Set([...Object.keys(manifest.suites), ...Object.keys(measured)])) {
    const previous = manifest.suites[suite] ?? {};
    const fresh = measured[suite] ?? {};
    const units = {};
    for (const unit of new Set([...Object.keys(previous), ...Object.keys(fresh)])) {
      if (!exists(unit.replace(/#.*$/, ''))) continue;
      const before = previous[unit];
      const now = fresh[unit];
      units[unit] =
        now === undefined ? before : before === undefined ? now : Math.round((before + now) / 2);
    }
    suites[suite] = Object.fromEntries(Object.entries(units).sort(([a], [b]) => (a < b ? -1 : 1)));
  }
  return { version: 1, suites };
};

const percent = (value) => `${Math.round(value * 100)}%`;
const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;
const limitLabel = (unit) => {
  const exception = exceptionFor(unit);
  return exception
    ? `limit ${exception.block / 1000} s, exception ${exception.issue}`
    : `limit ${UNIT_BUDGET_MS.block / 1000} s`;
};

/** One line per unit that compiled, loaded or waited on a shared fixture (`fixtures`). */
export const fixtureLines = (record) =>
  Object.entries(record.fixtures ?? {})
    .sort(([, left], [, right]) => right.compileMs + right.waitMs - left.compileMs - left.waitMs)
    .map(
      ([unit, f]) =>
        `fixture ${unit}: compile ${seconds(f.compileMs)} (CPU ${seconds(f.compileCpuMs)}), ` +
        `wait ${seconds(f.waitMs)}, load ${seconds(f.loadMs)} of ${seconds(record.units[unit] ?? 0)}`,
    );

export const formatReport = (records) => {
  const units = records
    .flatMap((record) => Object.entries(record.units).map(([unit, ms]) => ({ unit, ms })))
    .sort((left, right) => right.ms - left.ms);
  const lines = ['Top 10 slowest units', '| Unit | Duration |', '| --- | --- |'];
  for (const { unit, ms } of units.slice(0, 10)) lines.push(`| \`${unit}\` | ${seconds(ms)} |`);
  lines.push(
    '',
    'Per shard',
    '| Shard | Test wall | Sum of units | CPU |',
    '| --- | --- | --- | --- |',
  );
  const ordered = [...records].sort((left, right) => (left.slot < right.slot ? -1 : 1));
  for (const record of ordered) {
    const sum = Object.values(record.units).reduce((total, ms) => total + ms, 0);
    lines.push(
      `| ${record.slot} | ${seconds(record.wallMs)} | ${seconds(sum)} | ${percent(record.cpuUtilization)} |`,
    );
  }
  const fixtures = records.flatMap(fixtureLines);
  if (fixtures.length > 0) {
    lines.push('', 'Shared fixture compiles (inside unit wall time)');
    for (const line of fixtures.slice(0, 10)) lines.push(`- ${line}`);
  }
  lines.push('', 'Shard spread (slowest vs fastest test wall, per kind)');
  const kinds = Map.groupBy(ordered, (record) => record.slot.replace(/-.*$/, ''));
  for (const [kind, group] of kinds) {
    const walls = group.map((record) => record.wallMs);
    const max = Math.max(...walls);
    const spread = max > 0 ? (max - Math.min(...walls)) / max : 0;
    const cpu = group.reduce((total, record) => total + record.cpuUtilization, 0) / group.length;
    lines.push(
      `- ${kind}: ${group.length} shards, spread ${percent(spread)}, mean CPU ${percent(cpu)}`,
    );
  }
  return `${lines.join('\n')}\n`;
};

/**
 * Checks every shard record against the same budget before failing, so one blocked record
 * never hides an over-budget unit in a record checked after it (#522).
 */
export const runBudget = (records, log = console.log) => {
  let blockedTotal = 0;
  for (const record of records) {
    const { blocked, slow } = budgetViolations(record);
    for (const line of fixtureLines(record)) log(line);
    for (const [unit, ms] of slow) {
      const over = ms > UNIT_BUDGET_MS.block ? `; ${limitLabel(unit)}` : '';
      log(`::warning title=Slow test unit::${unit} took ${seconds(ms)} (target 90 s${over})`);
    }
    for (const [unit, ms] of blocked) {
      log(`::error title=Test unit over budget::${unit} took ${seconds(ms)} (${limitLabel(unit)})`);
    }
    if (blocked.length === 0) {
      log(`unit budget ok: ${Object.keys(record.units ?? {}).length} units in ${record.slot}`);
    }
    blockedTotal += blocked.length;
  }
  if (blockedTotal > 0) {
    throw new Error(`${blockedTotal} test unit(s) exceed their budget; split them`);
  }
};

const readBudgetRecords = (targets) =>
  targets.flatMap((target) =>
    target.endsWith('.json') ? [readJson(target)] : readShardTimings(target),
  );

/**
 * Overlays valid measured telemetry by test file onto the tracked seed manifest:
 * - valid finite non-negative durations from `telemetry` override the same test file in `tracked`
 * - tracked entries missing from `telemetry` are preserved
 * - units absent from both `tracked` and `telemetry` stay absent so planning remains fail-closed
 */
export const overlayTimings = (tracked, telemetry, exists = () => true) => {
  const validTelemetry =
    telemetry?.version === 1 && telemetry.suites && typeof telemetry.suites === 'object'
      ? telemetry.suites
      : {};
  const suites = {};
  for (const suite of new Set([...Object.keys(tracked.suites), ...Object.keys(validTelemetry)])) {
    const base = tracked.suites[suite] ?? {};
    const cached =
      validTelemetry[suite] && typeof validTelemetry[suite] === 'object'
        ? validTelemetry[suite]
        : {};
    const units = {};
    for (const [unit, ms] of Object.entries(base)) {
      if (!exists(unit.replace(/#.*$/, ''))) continue;
      if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) units[unit] = ms;
    }
    for (const [unit, ms] of Object.entries(cached)) {
      if (!exists(unit.replace(/#.*$/, ''))) continue;
      if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) units[unit] = ms;
    }
    suites[suite] = Object.fromEntries(Object.entries(units).sort(([a], [b]) => (a < b ? -1 : 1)));
  }
  return { version: 1, suites };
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

const main = (argv) => {
  const [command, target, ...rest] = argv;
  if (command === 'budget' && target) return runBudget(readBudgetRecords(argv.slice(1)));
  if (command === 'report' && target)
    return process.stdout.write(formatReport(readShardTimings(target)));
  if (command === 'merge' && target) {
    const flags = parseFlags(rest);
    const out = flags.out ?? path.join(ROOT, TIMING_MANIFEST);
    const basePath = flags.base ?? out;
    const manifest = existsSync(basePath)
      ? readTimingManifest(basePath)
      : { version: 1, suites: {} };
    const merged = mergeTimings(manifest, readShardTimings(target), (unit) =>
      existsSync(path.join(ROOT, unit)),
    );
    writeManifest(out, merged);
    const counts = Object.entries(merged.suites).map(
      ([suite, units]) => `${suite}=${Object.keys(units).length}`,
    );
    return console.log(`timing manifest refreshed: ${counts.join(', ')}`);
  }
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
      `timing manifest prepared (${telemetry ? 'telemetry overlaid' : 'tracked seeds only'}): ${counts.join(', ')}`,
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

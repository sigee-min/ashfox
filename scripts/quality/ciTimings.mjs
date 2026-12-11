import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import unitTimings from '../tests/unitTimings.js';

const { TIMING_MANIFEST, readTimingManifest } = unitTimings;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Straggler rule (#516): target 90 s, block at over 120 s when attributable. */
export const UNIT_BUDGET_MS = Object.freeze({ target: 90_000, block: 120_000 });

const USAGE = [
  'Usage: node scripts/quality/ciTimings.mjs <command>',
  '  budget <timings-dir|record.json...>          check units using ASHFOX_CI_EVENT and ASHFOX_CI_CHANGED_FILES',
  '  merge <timings-dir> [--base <f>] [--out <f>] refresh the timing manifest from main shard timings',
  '  overlay <telemetry.json> --out <file>        overlay cached telemetry onto tracked seed timings',
  '  report <timings-dir>                         slowest units, per-shard wall, CPU and spread',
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
  return readdirSync(dir, { recursive: true })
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

const updatedTiming = (before, now) =>
  now === undefined ? before : before === undefined ? now : Math.round((before + now) / 2);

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
      if (!exists(testFile(unit))) continue;
      units[unit] = updatedTiming(previous[unit], fresh[unit]);
    }
    suites[suite] = Object.fromEntries(Object.entries(units).sort(([a], [b]) => (a < b ? -1 : 1)));
  }
  return { version: 1, suites };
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

const budgetDiagnostic = (unit, ms, seed, context) => {
  const main = context.eventName === 'push';
  const estimate = main ? updatedTiming(seed, ms) : ms;
  const blocked =
    estimate > UNIT_BUDGET_MS.block && (main || changedUnit(unit, context.changedFiles));
  if (!blocked && ms <= UNIT_BUDGET_MS.target) return null;
  const over = ms > UNIT_BUDGET_MS.block || blocked;
  const details = [
    `seed ${seed === undefined ? 'unavailable' : seconds(seed)}`,
    ...(main ? [`updated average ${seconds(estimate)}`] : []),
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
    for (const [unit, ms] of Object.entries(record.units ?? {})) {
      const seed = context.manifest.suites[record.suite]?.[unit];
      const diagnostic = budgetDiagnostic(unit, ms, seed, context);
      if (!diagnostic) continue;
      log(diagnostic.line);
      if (diagnostic.blocked) blocked += 1;
    }
    if (blocked === 0) {
      log(`unit budget ok: ${Object.keys(record.units ?? {}).length} units in ${record.slot}`);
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
      if (!exists(testFile(unit))) continue;
      if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) units[unit] = ms;
    }
    for (const [unit, ms] of Object.entries(cached)) {
      if (!exists(testFile(unit))) continue;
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
  if (command === 'budget' && target) {
    return runBudget(readBudgetRecords(argv.slice(1)), {
      eventName: process.env.ASHFOX_CI_EVENT,
      changedFiles: JSON.parse(process.env.ASHFOX_CI_CHANGED_FILES || 'null'),
      // The tests job has already downloaded the overlaid manifest used by the merge command.
      manifest: readTimingManifest(),
    });
  }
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

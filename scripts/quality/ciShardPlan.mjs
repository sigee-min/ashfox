import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import unitTimings from '../tests/unitTimings.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Single source of PR CI matrix sizes; `.github/workflows/ci.yml` consumes the outputs. */
export const SHARD_PLAN = Object.freeze({
  quarters: 4,
  engine: 16,
  cli: 4,
  productGlb: 8,
});

const CAPTURE_GROUPS_PATH = 'apps/cli/tests/integration/captureGroups.json';

/** Quality jobs a required gate may accept as `skipped`, keyed by the track that skips them. */
const QUALITY_TRACK_JOBS = Object.freeze({
  products: ['products', 'products-determinism'],
  site: ['site-build', 'site-check'],
  sound: ['sound'],
});

export const readCaptureGroups = (root = ROOT) =>
  Object.keys(JSON.parse(readFileSync(path.join(root, CAPTURE_GROUPS_PATH), 'utf8')));

const shardEntry = (kind, index, total) => ({
  name: `${kind} ${index}/${total}`,
  kind,
  shard: `${index}/${total}`,
  slot: `${kind}-${index}-of-${total}`,
});

/**
 * Deals engine, CLI core and capture shards round-robin over the `tests (k)` quarters so
 * each shard belongs to exactly one required gate. Unaffected tracks contribute nothing.
 */
export const buildTestQuarters = (flags, captureGroups, plan = SHARD_PLAN) => {
  const quarters = Array.from({ length: plan.quarters }, () => []);
  const deal = (offset, entry) => quarters[offset % plan.quarters].push(entry);
  if (flags.engine) {
    for (let i = 1; i <= plan.engine; i += 1) deal(i - 1, shardEntry('engine', i, plan.engine));
  }
  if (flags.cli) {
    for (let i = 1; i <= plan.cli; i += 1) deal(i - 1, shardEntry('cli', i, plan.cli));
    captureGroups.forEach((group, i) =>
      deal(i + 1, {
        name: `capture ${group}`,
        kind: 'capture',
        group,
        slot: `capture-${group}`,
      }),
    );
  }
  return quarters;
};

/** Job ids the `quality` gate may accept as skipped for this event and these flags. */
export const qualitySkippableJobs = (flags, eventName) => [
  ...Object.entries(QUALITY_TRACK_JOBS).flatMap(([track, jobs]) => (flags[track] ? [] : jobs)),
  ...(eventName === 'pull_request' ? [] : ['pr-check']),
];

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

const runList = (runner, args, env = undefined) => {
  const result = spawnSync(process.execPath, [runner, ...args, '--list'], {
    cwd: ROOT,
    env: env ? { ...process.env, ...env } : process.env,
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

/** Measured-time load per shard from the timing manifest the runners pack with. */
const projectedLoads = (suite, shards) => {
  const weight = unitTimings.timingWeight(suite);
  return shards.map((files) => files.reduce((sum, file) => sum + weight(path.join(ROOT, file)), 0));
};

const verifyRunnerShards = (label, suite, runner, profileArgs, total) => {
  const all = runList(runner, profileArgs);
  const shards = Array.from({ length: total }, (_, i) =>
    runList(runner, [...profileArgs, '--shard', `${i + 1}/${total}`]),
  );
  const files = assertExactPartition(label, all, shards);
  const loads = projectedLoads(suite, shards);
  const max = Math.max(...loads);
  const spread = max > 0 ? Math.round(((max - Math.min(...loads)) / max) * 100) : 0;
  console.log(`${label}: projected LPT load max ${(max / 1000).toFixed(1)} s, spread ${spread}%`);
  return files;
};

/** CI self-check: the runners' own shard selection covers every test file exactly once. */
const verifyShardCoverage = (captureGroups, plan = SHARD_PLAN) => {
  const engineRunner = path.join(ROOT, 'packages/engine-core/run.js');
  const cliRunner = path.join(ROOT, 'apps/cli/run.js');
  const engine = verifyRunnerShards('engine-core', 'engine-core', engineRunner, [], plan.engine);
  const cli = verifyRunnerShards('CLI core', 'cli', cliRunner, ['core'], plan.cli);
  const capture = runList(cliRunner, ['capture'], { ASHFOX_CAPTURE_GROUP: '' });
  if (capture.length === 0 || captureGroups.length === 0) {
    throw new Error(`capture: expected capture files and groups, got ${capture.length} files`);
  }
  if (new Set(captureGroups).size !== captureGroups.length) {
    throw new Error(`capture: duplicate group in ${CAPTURE_GROUPS_PATH}`);
  }
  const captureSet = new Set(capture);
  const coveredCapture = new Set();
  for (const group of captureGroups) {
    const selected = runList(cliRunner, ['capture'], {
      ASHFOX_CAPTURE_GROUP: group,
    });
    if (selected.length !== 1 || !captureSet.has(selected[0])) {
      throw new Error(
        `capture: group "${group}" selected [${selected.join(', ')}]; expected 1 discovered capture file`,
      );
    }
    coveredCapture.add(selected[0]);
  }
  const uncovered = capture.filter((file) => !coveredCapture.has(file));
  if (uncovered.length > 0) {
    throw new Error(`capture: uncovered capture files [${uncovered.join(', ')}]`);
  }
  return { engine, cli, captureGroups: captureGroups.length };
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

export const formatPlanOutput = (flags, eventName, captureGroups, plan = SHARD_PLAN) => {
  const lines = buildTestQuarters(flags, captureGroups, plan).flatMap((entries, i) => [
    `test_q${i + 1}=${JSON.stringify({ include: entries })}`,
    `test_q${i + 1}_run=${entries.length > 0}`,
  ]);
  const productShards = Array.from(
    { length: plan.productGlb },
    (_, i) => `${i + 1}/${plan.productGlb}`,
  );
  lines.push(`product_shards=${JSON.stringify(productShards)}`);
  lines.push(`quality_skippable=${JSON.stringify(qualitySkippableJobs(flags, eventName))}`);
  return `${lines.join('\n')}\n`;
};

const parseArgs = (argv) => {
  const options = { eventName: '', flags: '', githubOutput: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--event') options.eventName = argv[++i] ?? '';
    else if (arg === '--flags') options.flags = argv[++i] ?? '';
    else if (arg === '--github-output') options.githubOutput = argv[++i] ?? '';
    else throw new Error(`Unexpected argument: ${arg}`);
  }
  if (!options.eventName) throw new Error('--event is required');
  return options;
};

const main = () => {
  const options = parseArgs(process.argv.slice(2));
  const flags = parseFlags(options.flags);
  const captureGroups = readCaptureGroups();
  const coverage = verifyShardCoverage(captureGroups);
  const output = formatPlanOutput(flags, options.eventName, captureGroups);
  if (options.githubOutput) appendFileSync(options.githubOutput, output, 'utf8');
  console.log(
    `Shard coverage ok: engine-core ${coverage.engine} files/${SHARD_PLAN.engine} shards, ` +
      `CLI core ${coverage.cli} files/${SHARD_PLAN.cli} shards, ` +
      `capture ${coverage.captureGroups} groups, products ${SHARD_PLAN.productGlb} GLB shards`,
  );
  process.stdout.write(output);
};

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) main();

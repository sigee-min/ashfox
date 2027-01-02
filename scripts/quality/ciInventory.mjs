import discovery from '../tests/discovery.js';
import shared from '../shared/index.js';
import tiers from '../config/ci-tiers.json' with { type: 'json' };
import captureGroups from '../../apps/cli/tests/integration/captureGroups.json' with { type: 'json' };
import { assertTiers, isStandard, requirements, tierOf } from './ciTiers.mjs';
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { assertWorkflowGuards, assertCheckRecords } from './ciWorkflow.mjs';
const ROOT = path.resolve(import.meta.dirname, '../..');
const engine = 'packages/engine-core';
const { compareText } = shared;

/** Every test unit by its stable id: a repository path, or the name of a capture group. */
export const discoverUnits = (root = ROOT, groups = captureGroups) => {
  const files = (kind, workspace) =>
    discovery
      .discoverTests(path.join(root, workspace, 'tests'))
      .map((file) => ({ kind, id: path.relative(root, file).split(path.sep).join('/') }));
  const captures = new Set(Object.values(groups));
  const units = [
    ...files('engine', engine),
    ...discovery.integrationRoots
      .flatMap((workspace) => files('cli', workspace))
      .filter(({ id }) => !captures.has(path.basename(id))),
    ...Object.keys(groups).map((id) => ({ kind: 'capture', id })),
  ];
  const index = new Map(units.map((unit) => [unit.id, unit]));
  if (index.size !== units.length) throw new Error('Duplicate discovered unit');
  return index;
};

const manifest = (dir) => JSON.parse(readFileSync(path.join(ROOT, dir, 'package.json'), 'utf8'));
export const needsSuites = (selected) =>
  selected.has(engine) || discovery.integrationRoots.some((root) => selected.has(root));
export function affected(paths) {
  const roots = manifest('').workspaces;
  if (!paths) return new Set(roots);
  const selected = new Set();
  for (const file of paths) {
    const owner = roots.find((dir) => file.startsWith(dir + '/'));
    if (
      !owner ||
      file.endsWith('/package.json') ||
      file.endsWith('/package-lock.json') ||
      file.split('/').includes('..')
    )
      return new Set(roots);
    selected.add(owner);
  }
  const packages = new Map(roots.map((dir) => [dir, manifest(dir)]));
  // The set grows while it is read, so consumers of consumers are reached as well.
  for (const dir of selected)
    for (const [next, pkg] of packages)
      if (
        ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].some(
          (section) => Object.hasOwn(pkg[section] ?? {}, packages.get(dir).name),
        )
      )
        selected.add(next);
  return selected;
}
function changes({ GITHUB_EVENT_NAME: event, ASHFOX_CI_BASE_SHA: base, ASHFOX_CI_HEAD_SHA: head }) {
  if (event !== 'pull_request' || ![base, head].every((x) => /^[0-9a-f]{40}$/.test(x))) return null;
  try {
    return execFileSync(
      'git',
      ['diff', '--no-renames', '--name-only', '-z', base + '...' + head, '--'],
      { cwd: ROOT, encoding: 'utf8' },
    )
      .split('\0')
      .filter(Boolean);
  } catch {
    return null;
  }
}

/** Pool size of the CI runner: an ordinary file holds one of its slots, an isolated file all of them. */
const SLOTS = 4;
const byId = (a, b) => compareText(a.id, b.id);

/** Longest first to the shard it leaves least loaded; a shard pays the native set-up once. */
export const spread = (units, total, table = tiers) => {
  const native = new Set(table.tools.native);
  const own = ({ id }) => table.weights[id] ?? table.defaultSeconds;
  const shards = Array.from({ length: total }, () => ({ seconds: 0, native: false, units: [] }));
  // Files of one row in `together` share a compiled world and are dealt as one piece.
  const row = ({ id }) => table.together.find((ids) => ids.includes(id))?.[0] ?? id;
  const pieces = [...Map.groupBy([...units].sort(byId), row).values()].map((members) => {
    const needs = members.some(({ id }) => native.has(id));
    const seconds = members.reduce((sum, unit) => sum + own(unit), 0);
    const alone = seconds + (needs ? table.setupSeconds.native : 0);
    return { id: members[0].id, members, needs, seconds, alone };
  });
  for (const piece of pieces.sort((a, b) => b.alone - a.alone || byId(a, b))) {
    const after = (shard) => shard.seconds + (shard.native ? piece.seconds : piece.alone);
    const target = shards.reduce((best, shard) => (after(shard) < after(best) ? shard : best));
    target.seconds = after(target);
    target.native ||= piece.needs;
    target.units.push(...piece.members);
  }
  for (const shard of shards) shard.units.sort(byId);
  return shards;
};

export function shardUnits(spec, tier, enabled = true) {
  const shard = discovery.parseShardSpec(spec);
  const index = discoverUnits();
  assertTiers(index);
  const job = { engine: [], cli: [], capture: [] };
  if (!enabled) return job;
  const units = [...index.values()].filter(({ id }) => tier === 'nightly' || isStandard(id));
  for (const { kind, id } of spread(units, shard.total)[shard.index - 1].units) job[kind].push(id);
  return job;
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2;
};

/** The time table as the logs of green `tests (n)` jobs measured it. */
export const measuredTimes = (logs, index) => {
  const elapsed = new Map();
  const setups = [];
  for (const log of logs) {
    for (const [, json] of log.matchAll(/Standard timing (\{.*\})/g)) {
      const { id, elapsedMs } = JSON.parse(json);
      if (index.has(id)) elapsed.set(id, [...(elapsed.get(id) ?? []), elapsedMs / 1000]);
    }
    const step =
      /^(\S+Z) ##\[group\]Run bash \S*native-wire\.sh[\s\S]*?^(\S+Z) ##\[group\]Run (?!bash)/m;
    const [, from, to] = step.exec(log) ?? [];
    if (to) setups.push((Date.parse(to) - Date.parse(from)) / 1000);
  }
  if (!elapsed.size || !setups.length) throw new Error('No timings in the logs');
  const share = (id) => (discovery.isPoolSubject(id) || discovery.isHeavyEngine(id) ? 1 : SLOTS);
  const weights = [...elapsed.keys()]
    .sort(compareText)
    .map((id) => [id, Math.max(1, Math.round(median(elapsed.get(id)) / share(id)))]);
  return {
    weights: Object.fromEntries(weights),
    setupSeconds: { native: Math.round(median(setups)) },
  };
};

/** `--refresh <run id>...`: rewrite the time table from the shard logs of those green runs. */
function refresh(runs) {
  const api = (...args) =>
    execFileSync('gh', ['api', ...args], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26 });
  const repo = 'repos/{owner}/{repo}/actions/';
  const logs = runs.flatMap((run) =>
    api(repo + 'runs/' + run + '/jobs', '--jq', '.jobs[]|select(.name|startswith("tests (")).id')
      .split('\n')
      .filter(Boolean)
      .map((job) => api('--allow-escape-sequences', repo + 'jobs/' + job + '/logs')),
  );
  const file = 'scripts/config/ci-tiers.json';
  const next = { ...tiers, ...measuredTimes(logs, discoverUnits()) };
  writeFileSync(path.join(ROOT, file), JSON.stringify(next, null, 2) + '\n');
  const style = ['--config', 'scripts/config/prettier.config.js'];
  execFileSync('npx', ['prettier', ...style, '--write', file], { cwd: ROOT, stdio: 'inherit' });
}

/** Only the shard with the native file runs this step, so its success proves the suites ran. */
export const NATIVE_STEP = 'Install pinned native wire toolchains for the assigned shard';

/** Whether the record is a green run of this repository that ran every suite on the pushed tree. */
export const isTestedRun = ({ run, behindBy, jobs }, { repo, tree, changed, checks }) =>
  !changed.some((file) => file.startsWith('.github/')) &&
  run.event === 'pull_request' &&
  run.conclusion === 'success' &&
  run.path === '.github/workflows/ci.yml' &&
  run.head_repository.full_name === repo &&
  run.head_commit.tree_id === tree &&
  // The head holds the previous main, so the merge that GitHub ran is this same tree.
  behindBy === 0 &&
  checks.every((name) => jobs.some((job) => job.name === name && job.conclusion === 'success')) &&
  jobs.some((job) =>
    job.steps.some((step) => step.name === NATIVE_STEP && step.conclusion === 'success'),
  );

/** The run whose test result a main push takes over; the tested-tree action records it. */
function takenRun(env, checks) {
  try {
    const record = JSON.parse(readFileSync(path.join(env.RUNNER_TEMP, 'tested-run.json'), 'utf8'));
    const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
    const { ASHFOX_CI_BASE_SHA: base, ASHFOX_CI_HEAD_SHA: head } = env;
    const pushed = {
      repo: env.GITHUB_REPOSITORY,
      tree: git('rev-parse', head + '^{tree}'),
      changed: git('diff', '--no-renames', '--name-only', base, head, '--').split('\n'),
      checks,
    };
    return isTestedRun(record, pushed) ? record.run : undefined;
  } catch (error) {
    console.log('No usable record of a tested run:', error.message);
  }
}

export function currentShard() {
  if (process.argv[2] !== '--shard') throw new Error('Expected --shard');
  const tier = tierOf(process.env.GITHUB_EVENT_NAME);
  const enabled = tier === 'nightly' || process.env.SUITES !== 'false';
  const spec = process.argv[3];
  return { spec, tier, job: shardUnits(spec, tier, enabled) };
}
if (import.meta.main && process.argv[2] === '--refresh') refresh(process.argv.slice(3));
else if (import.meta.main) {
  let outputs;
  if (process.argv[2]) outputs = requirements(currentShard().job);
  else {
    const workflow = readFileSync('.github/workflows/ci.yml', 'utf8');
    const taken = takenRun(process.env, assertCheckRecords(workflow));
    if (taken) console.log('Tests of this tree passed in ' + taken.html_url);
    const selected = affected(changes(process.env));
    console.log('Affected workspaces', ...selected);
    outputs = {
      suites: !taken && needsSuites(selected),
      cache_families: JSON.stringify(assertWorkflowGuards(workflow), (_, value) =>
        value instanceof RegExp ? value.source : value,
      ),
    };
  }
  for (const [name, value] of Object.entries(outputs))
    appendFileSync(process.env.GITHUB_OUTPUT, name + '=' + value + '\n');
}

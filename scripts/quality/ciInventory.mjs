import discovery from '../tests/discovery.js';
import tiers from '../config/ci-tiers.json' with { type: 'json' };
import { tierInventory, requirements, tierOf } from './ciTiers.mjs';
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { assertWorkflowGuards, assertCheckRecords } from './ciWorkflow.mjs';
const ROOT = path.resolve(import.meta.dirname, '../..');
const CAPTURE_GROUPS_PATH = 'apps/cli/tests/integration/captureGroups.json';

/** `{ group: file }` from the capture group map; each group runs one capture file. */
export const readCaptureGroups = (root = ROOT) =>
  JSON.parse(readFileSync(path.join(root, CAPTURE_GROUPS_PATH), 'utf8'));

export const discoveredIds = (root = ROOT, groups = readCaptureGroups(root)) => {
  const files = (workspace) =>
    discovery
      .discoverTests(path.join(root, workspace, 'tests'))
      .map((file) => path.relative(root, file).split(path.sep).join('/'));
  const captures = new Set(Object.values(groups));
  return [
    ...files('packages/engine-core'),
    ...discovery.integrationRoots
      .flatMap(files)
      .filter((file) => !captures.has(path.basename(file))),
    ...Object.keys(groups).map((group) => '#' + group),
  ];
};

const manifest = (dir) => JSON.parse(readFileSync(path.join(ROOT, dir, 'package.json'), 'utf8'));
const roots = manifest('').workspaces;
const engine = 'packages/engine-core';
export const needsSuites = (selected) =>
  selected.has(engine) || discovery.integrationRoots.some((root) => selected.has(root));
const dependencies = new Map(
  roots.map((root) => {
    const pkg = manifest(root);
    return [root, pkg];
  }),
);
const dependents = new Map(roots.map((dir) => [dir, new Set()]));
for (const [dir, pkg] of dependencies) {
  const deps = {
    ...pkg.dependencies,
    ...pkg.devDependencies,
    ...pkg.peerDependencies,
    ...pkg.optionalDependencies,
  };
  for (const [other, { name }] of dependencies)
    if (Object.hasOwn(deps, name)) dependents.get(other).add(dir);
}
export function affected(paths) {
  const selected = new Set();
  if (!paths) return new Set(roots);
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
  for (const dir of selected) for (const next of dependents.get(dir)) selected.add(next);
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

const assertHeavy = (heavy, all) => {
  const engineIds = new Set(all.filter((unit) => unit.kind === 'engine').map((unit) => unit.id));
  if (
    !Array.isArray(heavy) ||
    new Set(heavy).size !== heavy.length ||
    heavy.some((id) => !engineIds.has(id))
  )
    throw new Error('Invalid heavy engine units');
};

const assertWeights = (weights, all) => {
  const ids = new Set(all.map((unit) => (unit.kind === 'capture' ? '#' + unit.id : unit.id)));
  if (!weights || typeof weights !== 'object' || Array.isArray(weights))
    throw new Error('Invalid shard weights');
  for (const [id, value] of Object.entries(weights)) {
    if (!ids.has(id) || typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
      throw new Error('Invalid shard weight: ' + id);
  }
};

export const shardStratum = ({ kind, id }) =>
  kind === 'capture'
    ? 2
    : kind === 'cli'
      ? discovery.isPoolSubject(id)
        ? 1
        : 1.5
      : discovery.isHeavyEngine(id)
        ? 0
        : 0.5;

export const unitWeight = ({ kind, id }) => tiers.weights[kind === 'capture' ? '#' + id : id] ?? 1;

export function shardUnits(spec, tier, enabled = true) {
  const shard = discovery.parseShardSpec(spec);
  const groups = readCaptureGroups();
  const all = discoveredIds(ROOT, groups).map((id) =>
    id.startsWith('#')
      ? { kind: 'capture', id: id.slice(1) }
      : { kind: id.startsWith(engine + '/') ? 'engine' : 'cli', id },
  );
  assertHeavy(tiers.heavy, all);
  assertWeights(tiers.weights, all);
  const selected = tierInventory(all, tier === 'nightly');
  const job = { engine: [], cli: [], capture: [] };
  if (!enabled) return job;
  const queue = discovery.shardQueue(
    selected,
    shard,
    ({ kind, id }) =>
      kind === 'capture' ? 'apps/cli/tests/integration/' + groups[id] + '#' + id : id,
    shardStratum,
    unitWeight,
    // Median native step in seconds over three main and three Rust PR runs (#4898).
    ({ id }) => (tiers.tools.native.includes(id) ? 336 : 0),
  );
  for (const { kind, id } of queue) job[kind].push(id);
  return job;
}

export function currentShard() {
  if (process.argv[2] !== '--shard') throw new Error('Expected --shard');
  const tier = tierOf(process.env.GITHUB_EVENT_NAME);
  const enabled = tier === 'nightly' || process.env.SUITES !== 'false';
  const spec = process.argv[3];
  return { spec, tier, job: shardUnits(spec, tier, enabled) };
}
if (import.meta.main) {
  let outputs;
  if (process.argv[2]) outputs = requirements(currentShard().job);
  else {
    const workflow = readFileSync('.github/workflows/ci.yml', 'utf8');
    assertCheckRecords(workflow);
    const selected = affected(changes(process.env));
    console.log('Affected workspaces', ...selected);
    outputs = {
      suites: needsSuites(selected),
      cache_families: JSON.stringify(assertWorkflowGuards(workflow), (_, value) =>
        value instanceof RegExp ? value.source : value,
      ),
    };
  }
  for (const [name, value] of Object.entries(outputs))
    appendFileSync(process.env.GITHUB_OUTPUT, name + '=' + value + '\n');
}

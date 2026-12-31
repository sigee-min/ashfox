import discovery from '../tests/discovery.js';
import tiers from '../config/ci-tiers.json' with { type: 'json' };
import captureGroups from '../../apps/cli/tests/integration/captureGroups.json' with { type: 'json' };
import { assertTiers, isStandard, requirements, tierOf } from './ciTiers.mjs';
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { assertWorkflowGuards, assertCheckRecords } from './ciWorkflow.mjs';
const ROOT = path.resolve(import.meta.dirname, '../..');
const engine = 'packages/engine-core';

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

export const unitWeight = ({ id }) => tiers.weights[id] ?? 1;

export function shardUnits(spec, tier, enabled = true) {
  const shard = discovery.parseShardSpec(spec);
  const index = discoverUnits();
  assertTiers(index);
  const job = { engine: [], cli: [], capture: [] };
  if (!enabled) return job;
  const queue = discovery.shardQueue(
    [...index.values()].filter(({ id }) => tier === 'nightly' || isStandard(id)),
    shard,
    ({ id }) => id,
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

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { revisions, revisionGraphs } from './ciRevisions.mjs';
import { planDigest, validatePlan, formatPlanOutput } from './ciContract.mjs';
import { prepare } from './ciPlan.mjs';
import { buildTestClosureIndex, selectTestUnits } from './ciTestClosure.mjs';
import timings from '../tests/unitTimings.js';

const root = mkdtempSync(path.join(tmpdir(), 'ci-revisions-'));
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const write = (file, data) => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), data);
};
const commit = () => {
  git('add', '.');
  git(
    '-c',
    'user.name=sigee-min',
    '-c',
    'user.email=MinShiGee@gmail.com',
    'commit',
    '-qm',
    'test: snapshot fixture inputs',
  );
  return git('rev-parse', 'HEAD');
};
try {
  git('init', '-q');
  write('package.json', '{"workspaces":[]}');
  write(
    'tsconfig.json',
    JSON.stringify({
      compilerOptions: {
        baseUrl: '.',
        paths: { '@alias/*': ['packages/example/*'] },
      },
    }),
  );
  const wire = { kind: 'engine', id: 'packages/engine-core/tests/export/gamewire.test.ts' };
  const native = 'packages/engine-core/tests/support/nativewire/native.ts';
  const launch = "import {spawnSync} from 'node:child_process'; spawnSync('godot', ['--version']);";
  const resolveWire = () => buildTestClosureIndex(root).resolveUnit(wire, {});
  write(wire.id, "import '../support/nativewire/native';");
  write(native, launch);
  assert.equal(resolveWire().always, false);
  write(native, launch + "import fs from 'node:fs'; fs.readFileSync(process.argv[2]);");
  assert.equal(resolveWire().always, true);
  write(native, launch + "import './extra';");
  write('packages/engine-core/tests/support/nativewire/extra.ts', launch);
  assert.equal(resolveWire().always, true);
  const old = 'packages/example/source.ts';
  const next = 'packages/other/new.ts';
  write(old, 'export const sample = 1;');
  write(
    'packages/example/left.ts',
    "import {sample as alias} from '@alias/source';export const value=alias;",
  );
  write('packages/example/right.ts', "import {sample} from '@alias/source';");
  const a = 'packages/example/a.test.ts';
  const b = 'packages/example/b.test.ts';
  const c = 'packages/example/c.test.ts';
  write(a, "import './left';import './right';");
  write(b, 'export {};');
  write(c, 'export {};');
  const base = commit();
  mkdirSync(path.join(root, 'packages/other'));
  renameSync(path.join(root, old), path.join(root, next));
  write('packages/example/left.ts', 'export {};');
  write('packages/example/right.ts', 'export {};');
  write(b, "import '../other/new';");
  const head = commit();
  const env = { ASHFOX_CI_BASE_SHA: base, ASHFOX_CI_HEAD_SHA: head };
  const input = revisions(env, root);
  assert.deepEqual(input.changedFiles, [
    b,
    'packages/example/left.ts',
    'packages/example/right.ts',
    old,
    next,
  ]);
  const indexes = revisionGraphs(input, root);
  const units = [a, b, c].map((id) => ({ kind: 'engine', id }));
  for (const files of [
    [old, next],
    [next, old, old],
  ]) {
    const selected = selectTestUnits(units, files, {}, indexes);
    assert.deepEqual(selected.selectedUnits, units.slice(0, 2));
    assert.equal(selected.reasons['engine:' + a], 'base ' + old);
    assert.equal(selected.reasons['engine:' + b], 'head ' + next);
  }
  rmSync(path.join(root, next));
  const removed = commit();
  assert.throws(
    () => revisionGraphs({ base: head, head: removed, changedFiles: [next] }, root),
    /Unresolved dependency in packages\/example\/b.test/,
  );
  assert.throws(() => revisions({ ...env, ASHFOX_CI_HEAD_SHA: base }, root), /Stale/);
  assert.equal(
    revisions(
      {
        ...env,
        ASHFOX_CI_HEAD_SHA: removed,
        ASHFOX_CI_BASE_SHA: '0'.repeat(40),
      },
      root,
    ).changedFiles,
    null,
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}

const input = {
  event: 'pull_request',
  base: 'b'.repeat(40),
  head: 'a'.repeat(40),
  changedFiles: ['.github/workflows/ci.yml'],
};
const plan = prepare(input, timings.readTimingManifest());
const digest = planDigest(plan);
const empty = prepare({ ...input, changedFiles: [] }, timings.readTimingManifest());
assert.ok(empty.matrix.include.every((job) => !job.run));
assert.equal(empty.scope.flags.products, false);
assert.match(formatPlanOutput(empty), /^quality_skippable=\["tests1","tests2","tests3"\]$/m);
assert.deepEqual(empty.selection.excluded, plan.selection.included);
assert.match(formatPlanOutput(empty), /^build_cli=false$/m);
const soundOnly = {
  ...empty,
  scope: { ...empty.scope, staticTasks: ['release:sound'] },
};
assert.match(formatPlanOutput(soundOnly), /^build_cli=true$/m);
assert.equal(validatePlan(plan, { ...input, digest }), plan);
assert.throws(() => validatePlan(plan, { ...input, base: 'bad', digest }), /Stale/);
assert.throws(() => validatePlan(plan, { ...input, head: 'bad', digest }), /Stale/);
assert.throws(() => validatePlan({ ...plan, jobs: [] }, { ...input, digest }), /digest/);
assert.deepEqual(plan.selection.excluded, []);
for (const mutate of [
  (p) => (p.cacheInputs = {}),
  (p) => (p.projects = []),
  (p) => delete p.scope.flags.sound,
  (p) => (p.trace = 'false'),
  (p) => (p.event = 'push'),
  (p) => (p.scope.flags.products = false),
  (p) => (p.event = 'unsupported'),
  (p) => (p.jobs[0].load = -1),
  (p) => (p.scope.products.keys.models = 'bad'),
  (p) => p.nightlyOnly.pop(),
  (p) => (p.matrix.include[0].run = false),
  (p) => (p.matrix.include[0].chrome = !p.matrix.include[0].chrome),
  (p) => (p.matrix.include[0].native = !p.matrix.include[0].native),
  (p) => (p.budgets.cases = {}),
  (p) => p.jobs[0].engine.pop(),
  (p) => delete p.selection.reasons[p.selection.included[0]],
]) {
  const invalid = structuredClone(plan);
  mutate(invalid);
  assert.throws(
    () => validatePlan(invalid, { ...input, digest: planDigest(invalid) }),
    /Invalid CI|Inconsistent planned/,
  );
}
assert.ok(
  formatPlanOutput({
    ...plan,
    scope: { ...plan.scope, changedFiles: ['x'.repeat(200000)] },
  }).length < 10000,
);
const nightly = prepare(
  { ...input, event: 'schedule', changedFiles: [] },
  timings.readTimingManifest(),
);
assert.deepEqual(
  nightly.selection.included,
  [...plan.selection.included, ...plan.nightlyOnly].sort(),
);
assert.equal(nightly.selection.included.length, new Set(nightly.selection.included).size);
assert.ok(plan.nightlyOnly.length > 0);
const main = prepare({ ...input, event: 'push', changedFiles: null }, timings.readTimingManifest());
assert.deepEqual(main.selection.included, plan.selection.included);
for (const replay of [main, plan, nightly]) {
  assert.equal(replay.matrix.include.filter((row) => row.native).length, 1);
  const owner = replay.matrix.include.findIndex((row) => row.native);
  assert.ok(
    replay.jobs[owner].engine.includes('packages/engine-core/tests/export/gamewire.test.ts'),
  );
  assert.equal(replay.matrix.include[owner].chrome, true);
}
assert.deepEqual(
  main.jobs.flatMap((job) => job.capture),
  ['optics-metrics'],
);
assert.ok(nightly.jobs.every((job, i) => !job.capture.length || nightly.matrix.include[i].chrome));

if (plan.jobs.some((job) => job.load > 180000))
  console.warn('Full standard replay misses the 180 s ordinary PR target');
console.log(
  'Nightly planning replay',
  nightly.selection.selectedByKind,
  nightly.jobs.map((j) => j.load),
);
assert.equal(plan.trace, true);
assert.equal(plan.expectedJobs.length, 6);
assert.equal(
  plan.matrix.include.filter((row) => row.run).length + Number(plan.scope.flags.products),
  4,
);
assert.match(formatPlanOutput(plan), /^matrix=/m);
console.log(
  'Full standard planning replay',
  plan.selection.selectedByKind,
  plan.jobs.map((job) => job.load),
);

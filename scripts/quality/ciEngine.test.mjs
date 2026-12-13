import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { ALWAYS_UNIT_BUDGET, buildTestClosureIndex, selectTestUnits } from './ciTestClosure.mjs';
import { readCaptureGroups } from './ciInventory.mjs';
import { tierInventory } from './ciTiers.mjs';
import { matrixFor } from './ciContract.mjs';
import { resolveScope } from './ciRevisions.mjs';
import { planAffectedJobs } from './ciAssignments.mjs';
const ROOT = path.resolve(import.meta.dirname, '../..');
const makeUnit = (kind, id) => ({ kind, id });
// Ratchet against the real discovery authorities. No synthetic count or hand-maintained test list.
const list = (runner, args) =>
  JSON.parse(execFileSync(process.execPath, [runner, ...args, '--list'], { cwd: ROOT }));
const realGroups = readCaptureGroups();
const realUnits = [
  ...list('packages/engine-core/run.js', []).map((id) => makeUnit('engine', id)),
  ...list('apps/cli/run.js', ['default']).map((id) => makeUnit('cli', id)),
  ...Object.keys(realGroups).map((id) => makeUnit('capture', id)),
];
const leaf = 'packages/engine-core/src/animation/playback.ts';
const index = buildTestClosureIndex(ROOT);
const real = selectTestUnits(realUnits, [leaf], realGroups, index);
const sdk = 'packages/library/sdk/spec/lifeModels.ts';
const sdkSelection = selectTestUnits(realUnits, [sdk], realGroups, index);
for (const unit of realUnits) {
  const { files } = index.resolveUnit(unit, realGroups);
  if (![...files].some((file) => /\/support\/(propmodel|streets)\.ts$/.test(file))) continue;
  assert.equal(sdkSelection.reasons[unit.kind + ':' + unit.id], sdk, unit.id);
}
for (const [kind, cap] of Object.entries(ALWAYS_UNIT_BUDGET)) {
  assert.ok(
    real.alwaysCounts[kind] <= cap,
    `${kind} always count ${real.alwaysCounts[kind]} exceeds ratchet ${cap}`,
  );
}
assert.equal(real.reasons['cli:apps/cli/tests/integration/replaytime.test.ts'], leaf);
assert.ok(real.selectedByKind.engine / real.totalByKind.engine < 0.25);

const ik = selectTestUnits(
  realUnits,
  ['packages/engine-core/src/animation/ik2bone.ts'],
  realGroups,
  index,
);
const direct = 'engine:packages/engine-core/tests/animation/ik2bone.test.ts';
assert.ok(ik.reasons[direct]);
assert.ok(!real.reasons[direct]);
assert.ok(ik.selectedByKind.engine < ik.totalByKind.engine / 4);

const units = realUnits.map((unit) => ({ ...unit, cost: 1, exclusive: false }));
const { selected, project } = tierInventory(units, false);
const config = { runnerCpus: 4, testJobs: 3, discovery: units, project };
const cli = (name) => 'apps/cli/tests/integration/' + name + '.test.ts';
const engine = (name) => 'packages/engine-core/tests/' + name + '.test.ts';
const scans = [
  engine('program/lookwire'),
  engine('project/worldpostfx'),
  engine('audit/craftfloor'),
];
const animationCli = [
  'modeltexcache',
  'transientsnapshot',
  'workerpool',
  'workerreplycell',
  'workerreplyentry',
  'workerreplygrass',
  'workerreplysound',
  'workerreplyterrain',
  'workerreplyworld',
].map(cli);
const replay = (file) => {
  const { scope, indexes } = resolveScope(
    { event: 'pull_request', changedFiles: [file] },
    () => [index, index],
    () => ({ domains: [] }),
  );
  const { jobs, summary } = planAffectedJobs(
    selected,
    scope.flags,
    new Set(),
    scope.fallback ? null : [file],
    realGroups,
    indexes,
    config,
  );
  return { ids: summary.included, rows: matrixFor(jobs, scope.flags).include };
};
function expectShard(file, engineFiles, cliFiles, tools = {}, captures = []) {
  const { ids, rows } = replay(file);
  const required = [
    ...engineFiles.map((id) => 'engine:' + id),
    ...captures.map((id) => 'capture:' + id),
    ...cliFiles.map((id) => 'cli:' + id),
  ];
  assert.deepEqual(ids, [...new Set(required)].sort(), file);
  assert.deepEqual(
    rows,
    [1, 2, 3].map((shard) => ({
      shard,
      run: shard === 1,
      tests: shard === 1,
      engine: shard === 1 && engineFiles.length > 0,
      site: false,
      docs: false,
      cli: false,
      chrome: false,
      native: false,
      ...(shard === 1 ? tools : {}),
    })),
    file,
  );
  return ids;
}
function expectRuntimeShard(file, engineFiles, cliFiles, captures = []) {
  const required = { engine: [...engineFiles], cli: [...cliFiles], capture: [...captures] };
  // Check the runtime safety floor independently of the revision search.
  const effects = index.affectedEffects([file]);
  const selectedUnits = units.filter((unit) => {
    const info = index.resolveUnit(unit, realGroups);
    return (
      info.always ||
      (info.opaqueReads && info.files.has(file)) ||
      [...effects].some((effect) => effect !== info.entry && info.eager.has(effect))
    );
  });
  for (const unit of project({ selectedUnits, reasons: {} }).selectedUnits)
    required[unit.kind].push(unit.id);
  return expectShard(file, required.engine, required.cli, { cli: true }, required.capture);
}
const gamewire = engine('export/gamewire');
const wire = index.resolveUnit(makeUnit('engine', gamewire), realGroups);
assert.equal(wire.always, false);
for (const file of [
  'packages/engine-core/tests/export/fixtures/gamewire/Wet.cs',
  'packages/engine-core/tests/export/fixtures/gamewire/UnityStubs.cs',
  'packages/engine-core/tests/export/fixtures/gamewire/wet.gd',
  'docs/showcase/assets/models/tideline_heron.ashfox',
  'packages/library/sdk',
])
  assert.ok(wire.dataRoots.has(file), file);
expectRuntimeShard(
  'packages/engine-core/src/animation/ik2bone.ts',
  [direct.slice(7), ...scans],
  animationCli,
  ['optics-metrics'],
);
expectRuntimeShard(leaf, scans, [...animationCli, cli('replaytime')], ['optics-metrics']);
const usage = expectRuntimeShard('apps/cli/src/commands/usage.ts', [], [cli('sourcediag')]);
assert.ok(!usage.includes('engine:' + gamewire));
expectRuntimeShard(
  'packages/render-core/src/observation/modelRender.ts',
  [engine('project/worldssr')],
  [cli('replaytime')],
);
const testReader = engine('export/worldmodelprop');
expectShard(cli('gtao'), [testReader], [cli('gtao')], { chrome: true });
expectShard(gamewire, [gamewire, testReader], [], {
  native: true,
  chrome: true,
});
expectShard(cli('showcasecapture'), [testReader], [cli('worldshot')]);
const shared = replay('scripts/tests/pool.js');
assert.deepEqual(shared.ids, selected.map(({ kind, id }) => kind + ':' + id).sort());
assert.deepEqual(
  shared.ids.filter((id) => id.startsWith('capture:')),
  ['capture:optics-metrics'],
);
for (const name of ['native', 'chrome', 'site', 'docs'])
  assert.equal(shared.rows.filter((row) => row[name]).length, 1, name);

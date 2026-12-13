import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { ALWAYS_UNIT_BUDGET, buildTestClosureIndex, selectTestUnits } from './ciTestClosure.mjs';
import { readCaptureGroups } from './ciInventory.mjs';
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

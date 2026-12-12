import assert from 'node:assert/strict';

import { instantiateAsset } from '../../../src/compiler/program/asset/instantiate';
import {
  buildMotions,
  InstantiationLedger,
} from '../../../src/compiler/program/asset/instantiatePlan';
import { body, compileWorkspace, rig, root } from './parserfixture';

// Trap temporary array builders only on the source collections under test.
const guarded = <T>(items: readonly T[], method: 'filter' | 'flatMap'): readonly T[] =>
  Object.freeze(
    Object.defineProperty([...items], method, {
      get: () => assert.fail(`Unexpected ${method} during lowering`),
    }),
  );

const result = compileWorkspace(root, {
  body: body
    .replace('cube body', 'wedge opalFin')
    .replace('surface = skin.body;', 'slope = east; surface = skin.body;'),
  rig: rig.replace('key 1s', 'key 0.5s = (5deg, 0deg, 0deg) linear; key 1s'),
});
assert.ok(result.ok);
const { hir } = result;
const asset = Object.values(hir.assets)[0]!;
const component = hir.components[asset.uses[0]!.component.key]!;
const bone = component.geometry.statements[0]!;
assert.ok(bone.kind === 'typed-geometry-block');
const [wedge, ...siblings] = bone.statements;
assert.ok(wedge?.kind === 'typed-geometry-block');
const binding = wedge.statements.find((entry) => entry.kind === 'typed-geometry-surface-bind');
assert.ok(binding);
const guardedWedge = { ...wedge, statements: guarded(wedge.statements, 'filter') };
const geometry = {
  ...component.geometry,
  statements: [{ ...bone, statements: [guardedWedge, ...siblings] }],
};
const plan = instantiateAsset({
  ...hir,
  components: {
    ...hir.components,
    [component.symbol.key]: { ...component, geometry },
  },
});
assert.ok(plan.ok);
const [fin, privateBone] = plan.ir.instances[0]!.geometry;
assert.equal(fin?.id, 'body/root/opalFin');
assert.equal(fin?.slope, 'east');
assert.ok(fin?.surface);
assert.equal(fin.surface.span, binding.span);
assert.equal(fin.surface.chart, binding.chart);
assert.ok(Object.isFrozen(fin.surface));
assert.equal(privateBone?.surface, null);
assert.equal(privateBone.children[0]?.surface?.port, binding.surfacePort);

const motion = hir.motions[asset.motions[0]!.key]!;
const track = motion.tracks[0]!;
const [first, middle, last] = track.keyframes;
assert.ok(first && middle && last);
const rejected = { ...middle, value: { ...middle.value, values: [] } };
const keyframes = guarded([first, rejected, last], 'flatMap');
const issues: { code: string; span: typeof middle.span }[] = [];
const issue = (_path: string, span: typeof middle.span, code: string) =>
  issues.push({ span, code });
const ledger = new InstantiationLedger(issue);
const motions = {
  ...hir.motions,
  [motion.symbol.key]: { ...motion, tracks: [{ ...track, keyframes }] },
};
const [lowered] = buildMotions(
  {
    hir: { ...hir, motions },
    ledger,
    issue,
    pathFor: () => 'dragon/rig.ashfox',
    componentBindings: new Map(),
    diagnostics: [],
    nodeIds: new Set(),
  },
  asset,
);
assert.equal(ledger.snapshot().used.motionKeys, 3);
assert.deepEqual(issues, [{ code: 'asset.motion-frame-map', span: middle.span }]);
const keys = lowered!.channels[0]!.keys;
assert.ok(Object.isFrozen(keys));
assert.equal(keys.length, 2);
for (const [index, source] of [first, last].entries()) {
  const key = keys[index]!;
  assert.ok(Object.isFrozen(key));
  assert.equal(key.span, source.span);
  assert.equal(key.time, source.time);
  assert.equal(key.interpolation, source.interpolation);
  assert.equal(key.curve, source.curve);
  assert.deepEqual(key.value, source.value);
}

import assert from 'node:assert/strict';

import { lowerAssetRigAndMotions } from '../../../src/compiler/program/asset/canonicalRig';
import { assetExactNumber } from '../../../src/compiler/program/asset/value/contract';
import { instantiateAsset } from '../../../src/compiler/program/asset/instantiate';
import {
  buildMotions,
  InstantiationLedger,
} from '../../../src/compiler/program/asset/instantiatePlan';
import { body, compileWorkspace, frame, rig, root } from './parserfixture';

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
const issues: { path: string; code: string; span: typeof middle.span }[] = [];
const issue = (path: string, span: typeof middle.span, code: string) =>
  issues.push({ path, span, code });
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
assert.deepEqual(issues, [
  { path: 'dragon/rig.ashfox', code: 'asset.motion-frame-map', span: middle.span },
]);
const keys = lowered!.tracks[0]!.keyframes;
assert.ok(Object.isFrozen(keys));
assert.equal(keys.length, 2);
for (const [index, source] of [first, last].entries()) {
  const key = keys[index]!;
  assert.ok(Object.isFrozen(key));
  assert.equal(key, source);
  assert.equal(key.span, source.span);
  assert.equal(key.time, source.time);
  assert.equal(key.interpolation, source.interpolation);
  assert.equal(key.curve, source.curve);
  assert.deepEqual(key.value, source.value);
}

// The same frozen motion can be selected with two different skeletons.
const authored = compileWorkspace(root, {
  rig: rig
    .replace(
      'track chest.rotation',
      `
    expression eye { at 0s = open; }
    track root.scale {
      key 0s = (1, 1, 1) linear;
      key 1s = (1.25, 2, 1) linear;
    }
    track chest.rotation`,
    )
    .replace('10deg, 0deg, 0deg) step', '10.25deg, 0deg, 0deg) linear'),
});
assert.ok(authored.ok);
const shared = authored.hir;
const source = Object.values(shared.motions)[0]!;
const turned = compileWorkspace(root, {
  rig: rig.replaceAll(
    'u); ' + frame,
    'u); frame { x_axis = (0, 1, 0); y_axis = (-1, 0, 0); z_axis = (0, 0, 1); }',
  ),
});
assert.ok(turned.ok);
const identity = instantiateAsset(shared);
const rotated = instantiateAsset({ ...shared, skeletons: turned.hir.skeletons });
assert.ok(identity.ok && rotated.ok);
const original = identity.ir.motions[0]!;
const mapped = rotated.ir.motions[0]!;
assert.equal(original.tracks, source.tracks);
assert.equal(mapped.expressions, source.expressions);
assert.ok(Object.isFrozen(mapped.tracks));
assert.ok(!('channels' in mapped));
assert.ok(mapped.tracks.every((t) => !('keys' in t) && !('targetBoneId' in t)));
assert.deepEqual(
  mapped.tracks[1]!.keyframes[1]!.value.values[1]!.value,
  assetExactNumber(-41n, 4n, 'degree'),
);
assert.deepEqual(
  source.tracks[1]!.keyframes[1]!.value.values[0]!.value,
  assetExactNumber(41n, 4n, 'degree'),
);
const direct = lowerAssetRigAndMotions(rotated.ir);
assert.ok(direct.ok);
const clip = Object.values(direct.animations)[0]!;
const channels = Object.values(clip.channels);
assert.deepEqual(channels.find((c) => c.property === 'scale')!.keys[1]!.value, [2, 1.25, 1]);
const end = channels.find((c) => c.property === 'rotation')!.keys[1]!;
assert.deepEqual(end.value, [0, -10.25, 0]);
assert.equal(end.interpolation, 'linear');
assert.equal(end.quaternion, undefined);
assert.equal(direct.expressionSpecsByClipId[clip.id]![0]!.path, mapped.sourcePath);

const layered = compileWorkspace(root, {
  rig: rig.replace(
    'track chest.rotation',
    `
    pose high {
      root.scale = (1.5, 2, 1);
      root.rotation = (2deg, 0deg, 0deg);
      chest.rotation = (3deg, 0deg, 0deg);
    }
    at 0s pose high smooth;
    wave chest.rotation.x = breath(0.75s, 0.5) * 3deg;
    layer accent {
      mode = additive;
      weight = 0.5;
      mask = chest;
      at 0s pose high smooth;
      at 1s pose high smooth;
      wave root.scale.x = breath(0.75s, 0.5) * 0.25;
    }
    track chest.rotation`,
  ),
});
assert.ok(layered.ok, layered.ok ? '' : JSON.stringify(layered.diagnostics));
const base = Object.values(layered.hir.motions)[0]!;
const unchanged = instantiateAsset(layered.hir);
assert.ok(unchanged.ok);
assert.equal(unchanged.ir.motions[0]!.poses, base.poses);
assert.equal(unchanged.ir.motions[0]!.layers, base.layers);
assert.equal(unchanged.ir.motions[0]!.waves, base.waves);
const pose = base.poses[0]!;
// Duplicate an entry after typing to exercise the per-property accounting boundary.
const duplicate = { ...pose, entries: [...pose.entries, pose.entries[0]!] };
const withDuplicate = { ...base, poses: [duplicate] };
const bakedPlan = instantiateAsset({
  ...layered.hir,
  skeletons: turned.hir.skeletons,
  motions: { [base.symbol.key]: withDuplicate },
});
assert.ok(bakedPlan.ok);
assert.equal(bakedPlan.ir.budget.used.motionKeys, 2 + 3 * 3);
const bound = bakedPlan.ir.motions[0]!;
assert.equal(bound.poseKeys, base.poseKeys);
assert.equal(bound.layers[0]!.poseKeys, base.layers[0]!.poseKeys);
assert.equal(bound.layers[0]!.mask, base.layers[0]!.mask);
assert.equal(bound.waves[0]!.spec, base.waves[0]!.spec);
assert.equal(bound.waves[0]!.axis, 'y');
assert.equal(bound.waves[0]!.scale, -3);
assert.equal(bound.layers[0]!.waves[0]!.axis, 'y');
assert.equal(bound.layers[0]!.waves[0]!.scale, 0.25);
assert.deepEqual(
  bound.poses[0]!.entries[0]!.value.values.map((v) => v.value.numerator),
  [2n, 3n, 1n],
);
const baked = lowerAssetRigAndMotions(bakedPlan.ir);
assert.ok(baked.ok, baked.ok ? '' : JSON.stringify(baked.diagnostics));
const samples = Object.values(Object.values(baked.animations)[0]!.channels);
assert.ok(samples.some((c) => c.keys.some((k) => k.quaternion !== undefined)));
assert.deepEqual(samples.find((c) => c.property === 'scale')!.keys[0]!.value, [2, 1.5, 1]);
assert.deepEqual(samples.find((c) => c.keys.length > 2)!.keys[0]!.value, [0, -4.5, 0]);

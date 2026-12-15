import assert from 'node:assert/strict';
import { instantiateAsset } from '../../../src/compiler/program/asset/instantiate';
import { compileWorkspace, rig, root } from './parserfixture';
import { compileCreature, diagnosticCodes } from '../../animation/authorfixture';

const sourceWith = (body: string) =>
  rig.replace(
    '    track chest.rotation',
    `${body}
    track chest.rotation`,
  );
const compile = (body: string) => compileWorkspace(root, { rig: sourceWith(body) });
const pose = 'pose high { chest.rotation = (0deg, 0deg, 10deg); }';
const later = '1s + 1s / 1000000000000000000';
for (const time of ['0s', '1s', later]) {
  for (const body of [
    `${pose} at ${time} pose high smooth;`,
    `cue ${time} event "hit";`,
    `cue 0s..${time} event "hit";`,
    `expression eye { at ${time} = open; }`,
    `track root.rotation { key ${time} = (1deg,0deg,0deg) step; }`,
  ]) {
    const result = compile(body);
    assert.deepEqual(
      result.ok ? [] : result.diagnostics.map((d) => d.code),
      time === later ? ['asset.invalid-motion-key'] : [],
      body,
    );
  }
  const ik = compileCreature(
    `motion m : Rig {duration=1s; fps=20; loop=once; ik leg_l {foot_lock=0s..${time};}}`,
    ['m'],
  );
  assert.deepEqual(
    diagnosticCodes(ik),
    time === later ? ['asset.invalid-motion-key'] : [],
    JSON.stringify(ik.ok ? [] : ik.diagnostics),
  );
}
for (const range of ['1s..1s', '1s..0s']) {
  const result = compile(`expression eye {at ${range} = open;}`);
  assert.ok(!result.ok);
  assert.equal(result.diagnostics[0]?.code, 'asset.invalid-motion-key');
}
for (const range of ['1s..1s', '1s..1s - 1s / 1000000000000000000']) {
  const result = compile(`cue ${range} event "hit";`);
  assert.deepEqual(
    result.ok ? [] : result.diagnostics.map((d) => d.code),
    range === '1s..1s' ? [] : ['asset.invalid-motion-key'],
  );
}

for (const [body, channels, missing] of [
  ['secondary root : joint { stiffness = 1; }', 'position', 'rotation'],
  ['secondary spine : chain { stiffness = 1; }', 'position', 'rotation'],
  ['secondary spine : chain { stiffness = 1; }', 'rotation', ''],
  ['squash root { pivot = 1u; }', 'scale', 'position'],
  ['squash root { pivot = 0u; }', 'scale', ''],
  ['squash root { axis = x; pivot = 1u; }', 'scale', ''],
] as const) {
  const source = sourceWith(body)
    .replace('(rotation, scale)', channels)
    .replace('socket wing:', 'chain spine = [root, chest]; socket wing:');
  const result = compileWorkspace(root, { rig: source });
  assert.deepEqual(
    result.ok ? [] : result.diagnostics.map((d) => d.code),
    missing ? ['asset.motion-channel'] : [],
    JSON.stringify(result.ok ? [] : result.diagnostics),
  );
  if (!result.ok) assert.ok(result.diagnostics[0]!.message.includes(missing));
}

const valid = compile(
  `${pose} at 0s pose high anticipate(0.25); wave chest.rotation.x = breath(0.75s, 0.5) * 3deg;`,
);
assert.ok(valid.ok);
const { hir } = valid;
const motion = Object.values(hir.motions)[0]!;
assert.deepEqual(motion.poseKeys[0]!.curve, { kind: 'anticipate', params: [0.25] });
assert.deepEqual(motion.waves[0]!.spec, { kind: 'breath', period: 0.75, inhale: 0.5 });
assert.equal(motion.waves[0]!.scale, 3);
for (const body of [
  `${pose} at 0s pose high anticipate(7u);`,
  'wave chest.rotation.x = breath(7u);',
]) {
  const source = sourceWith(body);
  const result = compile(body);
  assert.ok(!result.ok);
  assert.deepEqual(
    result.diagnostics.map((d) => source.slice(d.span.start.offset, d.span.end.offset)),
    ['7u'],
  );
}

assert.ok(instantiateAsset(hir).ok);
const contract = Object.values(hir.rigs)[0]!;
const joints = { ...contract.joints, unbound: { ...contract.joints.chest!, id: 'unbound' } };
const rigs = { [contract.symbol.key]: { ...contract, joints } };
for (const target of ['track', 'pose']) {
  const invalid = {
    ...motion,
    tracks:
      target === 'track'
        ? motion.tracks.map((track) => ({ ...track, target: 'unbound' }))
        : motion.tracks,
    poses:
      target === 'pose'
        ? motion.poses.map((p) => ({
            ...p,
            entries: p.entries.map((e) => ({ ...e, target: 'unbound' })),
          }))
        : motion.poses,
  };
  const result = instantiateAsset({ ...hir, rigs, motions: { [motion.symbol.key]: invalid } });
  assert.ok(!result.ok);
  assert.ok(!('ir' in result));
  assert.deepEqual(
    result.diagnostics.map((d) => d.code),
    Array(target === 'pose' ? 1 : 2).fill('asset.motion-frame-map'),
  );
}

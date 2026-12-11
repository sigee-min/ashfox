import assert from 'node:assert/strict';

import { bakeClip } from '../../src/animation/bake';
import type { BakedClip, ClipSpec, JointTrack, Quat, RigJoint } from '../../src/animation/contract';
import { sampleBakedQuatChannel, sampleBakedVec3Channel } from '../../src/animation/numericChannel';
import { IDENTITY_QUAT, quatFromEulerXyzDeg, rotateVec3ByQuat } from '../../src/animation/quat';
import { buildRigJointIndex, computeWorldTransforms } from '../../src/animation/rigIndex';
import { multiplyMat4, trsMat4 } from '../../src/export/targets/gltf/mesh/transform';
import type { Vec3 } from '../../src/model/identity';

type LocalTrs = { readonly position: Vec3; readonly rotation: Quat; readonly scale: Vec3 };
type LocalPose = Readonly<Record<string, LocalTrs>>;

const joint = (
  id: string,
  parentId: string | null,
  restPosition: Vec3,
  restScale: Vec3 = [1, 1, 1],
): RigJoint => ({
  id,
  parentId,
  role: parentId === null ? 'root' : 'prop',
  channels: ['position', 'rotation', 'scale'],
  restPosition,
  restRotation: IDENTITY_QUAT,
  restScale,
});

const trs = (position: Vec3, rotationDeg: Vec3 = [0, 0, 0], scale: Vec3 = [1, 1, 1]): LocalTrs => ({
  position,
  rotation: quatFromEulerXyzDeg(rotationDeg),
  scale,
});

/** Exported/rendered authority: glTF node matrices composed parent-first (`M_parent * TRS`). */
const exportedWorld = (joints: readonly RigJoint[], pose: LocalPose): Map<string, number[]> => {
  const out = new Map<string, number[]>();
  for (const j of joints) {
    const local = pose[j.id]!;
    const m = trsMat4(local.position, local.rotation, local.scale);
    out.set(j.id, j.parentId ? multiplyMat4(out.get(j.parentId)!, m) : m);
  }
  return out;
};

const matPoint = (m: readonly number[], v: Vec3): Vec3 => [
  m[0]! * v[0] + m[4]! * v[1] + m[8]! * v[2] + m[12]!,
  m[1]! * v[0] + m[5]! * v[1] + m[9]! * v[2] + m[13]!,
  m[2]! * v[0] + m[6]! * v[1] + m[10]! * v[2] + m[14]!,
];

const assertVecClose = (actual: Vec3, expected: Vec3, tol: number, label: string): void => {
  const err = Math.hypot(actual[0] - expected[0], actual[1] - expected[1], actual[2] - expected[2]);
  assert.ok(err <= tol, `${label}: ${JSON.stringify(actual)} vs ${JSON.stringify(expected)}`);
};

/** The canonical FK evaluator must equal full TRS matrices for joint origins and local frames. */
const assertMatchesTrs = (joints: readonly RigJoint[], pose: LocalPose, label: string): void => {
  const world = computeWorldTransforms(buildRigJointIndex(joints), pose);
  const expected = exportedWorld(joints, pose);
  const probe: Vec3 = [0.7, -1.3, 2.1];
  for (const j of joints) {
    const got = world.get(j.id)!;
    const m = expected.get(j.id)!;
    assertVecClose(got.pos, matPoint(m, [0, 0, 0]), 1e-9, `${label}:${j.id} origin`);
    const local = rotateVec3ByQuat(
      [0, 0, 0].map((_, k) => probe[k]! * got.scale[k]!) as unknown as Vec3,
      got.quat,
    );
    const viaPose: Vec3 = [got.pos[0] + local[0], got.pos[1] + local[1], got.pos[2] + local[2]];
    assertVecClose(viaPose, matPoint(m, probe), 1e-9, `${label}:${j.id} frame`);
  }
};

// 1. Issue repro: identity rotation, parent uniform rest scale 2, child offset length 1 => 2.
{
  const joints = [joint('root', null, [0, 0, 0], [2, 2, 2]), joint('child', 'root', [0, 1, 0])];
  const pose: LocalPose = { root: trs([0, 0, 0], [0, 0, 0], [2, 2, 2]), child: trs([0, 1, 0]) };
  assertMatchesTrs(joints, pose, 'rest-scale');
  const world = computeWorldTransforms(buildRigJointIndex(joints), pose);
  assert.deepEqual(world.get('child')!.pos, [0, 2, 0]);
}

// 2. Animated uniform parent scale: every sampled scale reaches the child offset.
for (const s of [0.5, 1, 1.75, 3]) {
  const joints = [joint('root', null, [1, 2, 3]), joint('child', 'root', [0, 1, 0])];
  const pose: LocalPose = {
    root: trs([1, 2, 3], [10, 20, 30], [s, s, s]),
    child: trs([0.5, 1, -0.25], [0, 45, 0], [s, s, s]),
  };
  assertMatchesTrs(joints, pose, `animated-uniform-${s}`);
}

// 3. Non-uniform scale with rotation (shear-free: the scaled joint carries the rotation).
{
  const joints = [
    joint('root', null, [0, 0, 0]),
    joint('mid', 'root', [0, 1, 0]),
    joint('tip', 'mid', [1, 1, 1]),
  ];
  const pose: LocalPose = {
    root: trs([0.5, 1, -2], [30, -45, 15], [2, 0.5, 3]),
    mid: trs([1, -2, 0.5], [0, 0, 0], [1.5, 0.25, 2]),
    tip: trs([-1, 0.5, 2]),
  };
  assertMatchesTrs(joints, pose, 'nonuniform-rotated');
}

// 4. Multi-level hierarchy: rotations and uniform scales at every level compose parent-first.
{
  const ids = ['l0', 'l1', 'l2', 'l3', 'l4'];
  const joints = ids.map((id, i) => joint(id, i === 0 ? null : ids[i - 1]!, [0, 1, 0]));
  const pose: LocalPose = Object.fromEntries(
    ids.map((id, i) => {
      const s = 0.6 + 0.35 * i;
      return [id, trs([0.25 * i, 1, -0.5 * i], [15 * i, -20 * i, 35], [s, s, s])];
    }),
  );
  assertMatchesTrs(joints, pose, 'multi-level');
}

// 5. Unscaled fixtures keep bit-exact parity with the translation/rotation-only composition.
{
  const joints = [
    joint('a', null, [0, 0, 0]),
    joint('b', 'a', [0, 1, 0]),
    joint('c', 'b', [1, 0, 0]),
  ];
  const pose: LocalPose = {
    a: trs([1, 2, 3], [10, 20, 30]),
    b: trs([0, 1.5, -0.5], [-35, 5, 90]),
    c: trs([1, 0.25, 0], [0, 0, 45]),
  };
  const world = computeWorldTransforms(buildRigJointIndex(joints), pose);
  const b = world.get('b')!;
  const add = (x: Vec3, y: Vec3): Vec3 => [x[0] + y[0], x[1] + y[1], x[2] + y[2]];
  assert.deepEqual(b.pos, add([1, 2, 3], rotateVec3ByQuat([0, 1.5, -0.5], pose['a']!.rotation)));
  assert.deepEqual(world.get('c')!.pos, add(b.pos, rotateVec3ByQuat([1, 0.25, 0], b.quat)));
  assert.deepEqual(b.scale, [1, 1, 1]);
}

const track = (
  jointId: string,
  property: 'position' | 'scale',
  keys: readonly [number, Vec3][],
): JointTrack => ({
  jointId,
  property,
  keys: keys.map(([time, value]) => ({ time, value, curve: { kind: 'linear' } })),
});

/** Exported world matrices of a baked clip at time `t` (absent channels hold rest). */
const bakedExportedWorld = (clip: ClipSpec, baked: BakedClip, t: number) => {
  const channel = (id: string, property: 'position' | 'rotation' | 'scale') =>
    baked.channels.find((c) => c.jointId === id && c.property === property);
  const pose: Record<string, LocalTrs> = {};
  for (const j of clip.rig.joints) {
    pose[j.id] = {
      position: sampleBakedVec3Channel(channel(j.id, 'position'), t, j.restPosition),
      rotation: sampleBakedQuatChannel(channel(j.id, 'rotation'), t, j.restRotation),
      scale: sampleBakedVec3Channel(channel(j.id, 'scale'), t, j.restScale),
    };
  }
  return exportedWorld(clip.rig.joints, pose);
};

const legClip = (id: string, hipRestScale: Vec3, tracks: readonly JointTrack[]): ClipSpec => ({
  id,
  name: id,
  duration: 1,
  fps: 20,
  loop: 'once',
  rig: {
    joints: [
      joint('hip', null, [0, 3.6, 0], hipRestScale),
      joint('thigh', 'hip', [0.3, 0, 0]),
      joint('shin', 'thigh', [0, -1, 0]),
      joint('foot', 'shin', [0, -1, 0]),
    ],
    ikLimbs: [
      {
        id: 'leg',
        chain: ['thigh', 'shin'],
        endEffectorId: 'foot',
        pole: [0, 0, 1],
        ground: 0,
        footLockWindows: [{ start: 0, end: 1 }],
      },
    ],
  },
  layers: [{ id: 'base', mode: 'base', tracks }],
});

/**
 * The IK solve must land the exported (glTF-composed) foot on its planted ground anchor and
 * keep each exported segment at the scaled length the solver measured.
 */
const assertPlantedInExportSpace = (clip: ClipSpec, segScaleAt: (t: number) => number): void => {
  const baked = bakeClip(clip);
  const footAt = (t: number) =>
    matPoint(bakedExportedWorld(clip, baked, t).get('foot')!, [0, 0, 0]);
  const anchor = footAt(0.2);
  assert.ok(Math.abs(anchor[1]) < 0.02, `${clip.id}: planted foot on ground (${anchor[1]})`);
  for (const t of [0.2, 0.35, 0.5, 0.65, 0.8]) {
    const world = bakedExportedWorld(clip, baked, t);
    const at = (id: string) => matPoint(world.get(id)!, [0, 0, 0]);
    assertVecClose(at('foot'), anchor, 0.03, `${clip.id}: planted foot@${t}`);
    const s = segScaleAt(t);
    const upper = Math.hypot(
      ...([0, 1, 2].map((k) => at('shin')[k]! - at('thigh')[k]!) as [number, number, number]),
    );
    assert.ok(
      Math.abs(upper - s) < 1e-3,
      `${clip.id}: exported upper segment ${upper} vs ${s}@${t}`,
    );
  }
};

// 6. IK under authored rest scale 2: limb reach is 4 world units, not the unscaled 2.
assertPlantedInExportSpace(
  legClip(
    'ik_rest_scale',
    [2, 2, 2],
    [
      track('hip', 'position', [
        [0, [0, 0, 0]],
        [1, [0, 0, 0.5]],
      ]),
    ],
  ),
  () => 2,
);

// 7. IK under animated uniform parent scale: segment lengths follow the sampled scale.
assertPlantedInExportSpace(
  legClip(
    'ik_animated_scale',
    [1, 1, 1],
    [
      track('hip', 'scale', [
        [0, [2, 2, 2]],
        [1, [2.5, 2.5, 2.5]],
      ]),
    ],
  ),
  (t) => 2 + 0.5 * t,
);

// 8. Secondary forcing reads the scaled parent motion: a parent offset scaled by 2 forces the
// chain exactly like the same world motion authored unscaled.
{
  const secondaryClip = (rootScale: number, sway: number): ClipSpec => ({
    id: `sway_${rootScale}`,
    name: 'sway',
    duration: 1,
    fps: 20,
    loop: 'once',
    rig: {
      joints: [
        joint('root', null, [0, 0, 0], [rootScale, rootScale, rootScale]),
        joint('mid', 'root', [0, 0, 0]),
        joint('tail1', 'mid', [0, -1, 0]),
        joint('tail2', 'tail1', [0, -1, 0]),
      ],
      chains: [{ id: 'tail', joints: ['tail1', 'tail2'] }],
    },
    layers: [
      {
        id: 'base',
        mode: 'base',
        tracks: [
          track('mid', 'position', [
            [0, [0, 0, 0]],
            [0.3, [sway, 0, 0]],
            [0.6, [-sway, 0, 0]],
            [1, [0, 0, 0]],
          ]),
        ],
      },
    ],
    secondaries: [
      { id: 'tail', targetKind: 'chain', targetId: 'tail', stiffness: 40, damping: 0.4 },
    ],
  });
  const rotations = (clip: ClipSpec) =>
    bakeClip(clip)
      .channels.filter((c) => c.jointId.startsWith('tail') && c.property === 'rotation')
      .map((c) => ({ id: c.jointId, keys: c.keys }));
  const scaled = rotations(secondaryClip(2, 0.5));
  assert.ok(scaled.length > 0, 'secondary chain is baked');
  assert.deepEqual(scaled, rotations(secondaryClip(1, 1)));
  assert.notDeepEqual(scaled, rotations(secondaryClip(2, 1)));
}

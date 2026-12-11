import assert from 'node:assert/strict';

import { bakeClip } from '../../src/animation/bake';
import type { ClipSpec, RigJoint } from '../../src/animation/contract';
import { IDENTITY_QUAT, quatFromEulerXyzDeg, rotateVec3ByQuat } from '../../src/animation/quat';
import { buildRigJointIndex, computeWorldTransforms } from '../../src/animation/rigIndex';
import {
  composeWorldPose,
  invertMat3,
  localVectorOf,
  mulMat3Vec3,
  worldPointOf,
  worldPoseFromTrs,
} from '../../src/animation/worldPose';
import type { Vec3 } from '../../src/model/identity';
import {
  assertVecClose,
  bakedExportedWorld,
  exportedWorld,
  joint,
  legClip,
  matPoint,
  track,
  trs,
  type LocalPose,
} from './rigscalefixture';

/** The canonical FK evaluator must equal full TRS matrices for joint origins, frames and inverses. */
const assertMatchesTrs = (joints: readonly RigJoint[], pose: LocalPose, label: string): void => {
  const world = computeWorldTransforms(buildRigJointIndex(joints), pose);
  const expected = exportedWorld(joints, pose);
  const probe: Vec3 = [0.7, -1.3, 2.1];
  for (const j of joints) {
    const got = world.get(j.id)!;
    const m = expected.get(j.id)!;
    const expectedOrigin = matPoint(m, [0, 0, 0]);
    const expectedProbe = matPoint(m, probe);
    assertVecClose(got.pos, expectedOrigin, 1e-9, `${label}:${j.id} origin`);
    assertVecClose(worldPointOf(got, probe), expectedProbe, 1e-9, `${label}:${j.id} frame`);
    const worldDelta: Vec3 = [
      expectedProbe[0] - got.pos[0],
      expectedProbe[1] - got.pos[1],
      expectedProbe[2] - got.pos[2],
    ];
    assertVecClose(localVectorOf(got, worldDelta), probe, 1e-9, `${label}:${j.id} inverse`);
  }
};

// 1. Issue repro: identity rotation, parent uniform rest scale 2, child offset length 1 => 2.
{
  const joints = [joint('root', null, [0, 0, 0], [2, 2, 2]), joint('child', 'root', [0, 1, 0])];
  const pose: LocalPose = {
    root: trs([0, 0, 0], [0, 0, 0], [2, 2, 2]),
    child: trs([0, 1, 0]),
  };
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

// 3. Non-uniform scale with rotation (both scaled-joint rotation and rotated descendants / shear).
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

// 3b. Rotated descendant under non-uniform ancestor scale (exact affine composition, no commutation).
{
  const joints = [
    joint('root', null, [0, 0, 0], [2, 1, 1]),
    joint('child', 'root', [0, 0, 0]),
    joint('grandchild', 'child', [1, 0, 0]),
  ];
  const pose: LocalPose = {
    root: trs([0, 0, 0], [0, 0, 0], [2, 1, 1]),
    child: trs([0, 0, 0], [0, 0, 45]),
    grandchild: trs([1, 0, 0]),
  };
  assertMatchesTrs(joints, pose, 'nonuniform-rotated-descendant');
  const world = computeWorldTransforms(buildRigJointIndex(joints), pose);
  assertVecClose(
    world.get('grandchild')!.pos,
    [Math.SQRT2, Math.SQRT1_2, 0],
    1e-9,
    'grandchild exact affine position',
  );

  // Deep multi-level sheared hierarchy: non-uniform scales and rotations at every level.
  const deepJoints = [
    joint('s0', null, [0, 0, 0]),
    joint('s1', 's0', [0, 1, 0]),
    joint('s2', 's1', [1, 0, 0]),
    joint('s3', 's2', [0, 0, -1]),
  ];
  const deepPose: LocalPose = {
    s0: trs([1, -0.5, 2], [20, -35, 10], [2, 0.75, 1.5]),
    s1: trs([0.5, 1, -0.25], [-15, 45, 30], [0.8, 1.6, 1.2]),
    s2: trs([1, -0.5, 0.75], [40, -25, -50], [1.3, 0.9, 2.1]),
    s3: trs([-0.6, 1.2, -0.8], [10, 60, -15], [1, 1, 1]),
  };
  assertMatchesTrs(deepJoints, deepPose, 'nonuniform-deep-sheared');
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

// 5. Unscaled fixtures keep parity with translation/rotation-only composition and TRS matrices.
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
  assertMatchesTrs(joints, pose, 'unscaled');
  const world = computeWorldTransforms(buildRigJointIndex(joints), pose);
  const b = world.get('b')!;
  const add = (x: Vec3, y: Vec3): Vec3 => [x[0] + y[0], x[1] + y[1], x[2] + y[2]];
  assertVecClose(
    b.pos,
    add([1, 2, 3], rotateVec3ByQuat([0, 1.5, -0.5], pose['a']!.rotation)),
    1e-12,
    'unscaled:b',
  );
  assertVecClose(
    world.get('c')!.pos,
    add(b.pos, rotateVec3ByQuat([1, 0.25, 0], b.quat)),
    1e-12,
    'unscaled:c',
  );
}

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
      {
        id: 'tail',
        targetKind: 'chain',
        targetId: 'tail',
        stiffness: 40,
        damping: 0.4,
      },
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

// 9. Small nonsingular accumulated scale (det = 1.25e-13) remains invertible for local vectors and IK.
{
  const rootPose = worldPoseFromTrs([0, 0, 0], IDENTITY_QUAT, [0.01, 0.01, 0.01]);
  const childPose = composeWorldPose(rootPose, [0, 0, 0], IDENTITY_QUAT, [0.005, 0.005, 0.005]);
  const inv = invertMat3(childPose.linear);
  assert.ok(inv !== null, 'small uniform scale 0.00005 must remain invertible');
  const probe: Vec3 = [1.5, -2.5, 0.75];
  const worldDelta = mulMat3Vec3(childPose.linear, probe);
  assertVecClose(localVectorOf(childPose, worldDelta), probe, 1e-9, 'small-scale localVectorOf');

  const smallClip: ClipSpec = {
    id: 'ik_small_nonsingular_scale',
    name: 'ik_small_nonsingular_scale',
    duration: 1,
    fps: 20,
    loop: 'once',
    rig: {
      joints: [
        joint('root', null, [0, 0, 0], [0.01, 0.01, 0.01]),
        joint('hip', 'root', [0, 0.008, 0], [0.005, 0.005, 0.005]),
        joint('thigh', 'hip', [0, 0, 0]),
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
    layers: [
      {
        id: 'base',
        mode: 'base',
        tracks: [
          track('hip', 'position', [
            [0, [0, 0, 0]],
            [1, [0, 0, 0.001]],
          ]),
        ],
      },
    ],
  };
  const baked = bakeClip(smallClip);
  const footAt = (t: number) =>
    matPoint(bakedExportedWorld(smallClip, baked, t).get('foot')!, [0, 0, 0]);
  const anchor = footAt(0.2);
  assert.ok(Math.abs(anchor[1]) < 1e-6, `small-scale IK foot planted on ground (${anchor[1]})`);
  for (const t of [0.2, 0.5, 0.8]) {
    assertVecClose(footAt(t), anchor, 2e-6, `small-scale IK foot@${t}`);
  }
}

// 10. Singular (zero-axis) pose preserves exact inverse scale on surviving axes and keeps IK finite.
{
  const singularDiag = worldPoseFromTrs([0, 0, 0], IDENTITY_QUAT, [0, 2, 2]);
  assert.equal(invertMat3(singularDiag.linear), null, 'zero-axis matrix is singular');
  assertVecClose(
    localVectorOf(singularDiag, [0, 2, 0]),
    [0, 1, 0],
    1e-9,
    'singular diagonal preserves Y scale',
  );
  assertVecClose(
    localVectorOf(singularDiag, [5, 2, 4]),
    [0, 1, 2],
    1e-9,
    'singular diagonal preserves surviving Y/Z and zeros collapsed X',
  );
  const rotatedSingular = worldPoseFromTrs([0, 0, 0], quatFromEulerXyzDeg([0, 0, 90]), [0, 2, 3]);
  const recovered = localVectorOf(rotatedSingular, [-2, 0, 6]);
  assertVecClose(recovered, [0, 1, 2], 1e-9, 'rotated singular preserves surviving axes');
  assertVecClose(
    mulMat3Vec3(rotatedSingular.linear, recovered),
    [-2, 0, 6],
    1e-9,
    'rotated singular forward map matches world delta',
  );

  // Collapsing the parent X axis makes the rotated/scaled descendant's first two
  // columns parallel, not orthogonal. The forward map cannot detect null-space
  // displacement, so check the actual minimum-norm local vector.
  for (const scale of [1, 1e-5, 1e5]) {
    const parent = worldPoseFromTrs([0, 0, 0], IDENTITY_QUAT, [0, scale, scale]);
    const descendant = composeWorldPose(parent, [0, 0, 0], quatFromEulerXyzDeg([0, 0, 45]), [
      0.3 / Math.SQRT1_2,
      Math.SQRT2,
      1,
    ]);
    assert.equal(invertMat3(descendant.linear), null);
    assertVecClose(
      localVectorOf(descendant, [5 * scale, scale, 2 * scale]),
      [0.3 / 1.09, 1 / 1.09, 2],
      1e-9,
      `singular composed minimum-norm inverse (scale ${scale})`,
    );
  }

  // Rotate the collapsed parent as well, and collapse two axes. Only the
  // descendant's projected Y row contributes, even for an off-image world delta.
  const parentRot = quatFromEulerXyzDeg([20, -35, 10]);
  const rankOneParent = worldPoseFromTrs([0, 0, 0], parentRot, [0, 2, 0]);
  const rankOneChild = composeWorldPose(
    rankOneParent,
    [0, 0, 0],
    quatFromEulerXyzDeg([0, 0, 45]),
    [1, 2, 1],
  );
  assertVecClose(
    localVectorOf(rankOneChild, rotateVec3ByQuat([5, Math.SQRT2, 3], parentRot)),
    [0.2, 0.4, 0],
    1e-9,
    'rank-one composed minimum-norm inverse',
  );

  const baked = bakeClip(legClip('ik_singular_scale', [0, 2, 2], []));
  for (const ch of baked.channels) {
    for (const key of ch.keys) {
      assert.ok(
        (key.value as readonly number[]).every(Number.isFinite),
        `non-finite key in ${ch.jointId}:${ch.property}`,
      );
    }
  }
}

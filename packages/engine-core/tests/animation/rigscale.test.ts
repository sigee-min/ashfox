import assert from 'node:assert/strict';

import { bakeClip } from '../../src/animation/bake';
import type { BakedClip, ClipSpec, JointTrack, Quat, RigJoint } from '../../src/animation/contract';
import { sampleBakedQuatChannel, sampleBakedVec3Channel } from '../../src/animation/numericChannel';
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
import { multiplyMat4, trsMat4 } from '../../src/export/targets/gltf/mesh/transform';
import type { Vec3 } from '../../src/model/identity';

type LocalTrs = {
  readonly position: Vec3;
  readonly rotation: Quat;
  readonly scale: Vec3;
};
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

const track = (
  jointId: string,
  property: 'position' | 'rotation' | 'scale',
  keys: readonly [number, Vec3][],
): JointTrack => ({
  jointId,
  property,
  keys: keys.map(([time, value]) => ({
    time,
    value,
    curve: { kind: 'linear' },
  })),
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

// 7b. IK under non-uniform ancestor scale + rotated hierarchy (sheared parent space):
// exported glTF foot lands on the ground anchor and knee bends toward the world pole (+Z).
const assertNonUniformIkPlanted = (clip: ClipSpec, pole: Vec3): void => {
  const baked = bakeClip(clip);
  const at = (world: ReadonlyMap<string, number[]>, id: string): Vec3 =>
    matPoint(world.get(id)!, [0, 0, 0]);
  const anchor = at(bakedExportedWorld(clip, baked, 0.2), 'foot');
  assert.ok(Math.abs(anchor[1]) < 0.02, `${clip.id}: planted foot on ground (${anchor[1]})`);
  for (const t of [0.2, 0.35, 0.5, 0.65, 0.8]) {
    const world = bakedExportedWorld(clip, baked, t);
    const hip = at(world, 'thigh');
    const knee = at(world, 'shin');
    const foot = at(world, 'foot');
    assertVecClose(foot, anchor, 0.03, `${clip.id}: planted foot@${t}`);
    const hf: Vec3 = [foot[0] - hip[0], foot[1] - hip[1], foot[2] - hip[2]];
    const hk: Vec3 = [knee[0] - hip[0], knee[1] - hip[1], knee[2] - hip[2]];
    const hfLen2 = hf[0] * hf[0] + hf[1] * hf[1] + hf[2] * hf[2];
    const proj = (hk[0] * hf[0] + hk[1] * hf[1] + hk[2] * hf[2]) / hfLen2;
    const bend: Vec3 = [hk[0] - proj * hf[0], hk[1] - proj * hf[1], hk[2] - proj * hf[2]];
    const poleDot = bend[0] * pole[0] + bend[1] * pole[1] + bend[2] * pole[2];
    assert.ok(poleDot > 0.05, `${clip.id}: knee bends toward world pole@${t} (${poleDot})`);
  }
};

// Non-uniform rotated ancestor + sheared parent chain (`root` non-uniform scale -> `hip` rotated).
assertNonUniformIkPlanted(
  {
    id: 'ik_nonuniform_sheared_ancestor',
    name: 'ik_nonuniform_sheared_ancestor',
    duration: 1,
    fps: 20,
    loop: 'once',
    rig: {
      joints: [
        joint('root', null, [0, 0, 0], [1.8, 1.4, 0.8]),
        joint('hip', 'root', [0, 1.65, 0], [1.1, 1.0, 1.2]),
        joint('thigh', 'hip', [0.2, 0, 0]),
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
          track('hip', 'rotation', [
            [0, [0, 25, 10]],
            [1, [8, 40, -5]],
          ]),
          track('hip', 'position', [
            [0, [0, 0, 0]],
            [1, [0.15, 0, 0.25]],
          ]),
        ],
      },
    ],
  },
  [0, 0, 1],
);

// 7c. IK with non-uniform scale on thigh, shin AND animated rotated non-uniform hip.
assertNonUniformIkPlanted(
  {
    id: 'ik_nonuniform_limb_and_ancestor',
    name: 'ik_nonuniform_limb_and_ancestor',
    duration: 1,
    fps: 20,
    loop: 'once',
    rig: {
      joints: [
        joint('hip', null, [0, 2.35, 0], [1.6, 1.2, 0.9]),
        joint('thigh', 'hip', [0.25, 0, 0], [1.4, 1.1, 0.85]),
        joint('shin', 'thigh', [0, -1, 0], [0.9, 1.3, 1.1]),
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
          track('hip', 'scale', [
            [0, [1.6, 1.2, 0.9]],
            [1, [1.9, 1.4, 1.1]],
          ]),
          track('hip', 'rotation', [
            [0, [5, 20, -10]],
            [1, [-5, 30, 5]],
          ]),
          track('hip', 'position', [
            [0, [0, 0, 0]],
            [1, [0.1, 0, 0.25]],
          ]),
        ],
      },
    ],
  },
  [0, 0, 1],
);

// 7d. Non-uniform upper limb with stretch axis outside the rest-selected bend plane:
// identity parent, unit -Y offsets, upper scale [1,1,4], pole +X, ground target 3u below hip.
// The XY rest bend plane has max reach 2, but rotating lower toward Z reaches 3u while twisting knee to +X.
assertNonUniformIkPlanted(
  {
    id: 'ik_nonuniform_out_of_plane_stretch',
    name: 'ik_nonuniform_out_of_plane_stretch',
    duration: 1,
    fps: 20,
    loop: 'once',
    rig: {
      joints: [
        joint('hip', null, [0, 3, 0]),
        joint('thigh', 'hip', [0, 0, 0], [1, 1, 4]),
        joint('shin', 'thigh', [0, -1, 0]),
        joint('foot', 'shin', [0, -1, 0]),
      ],
      ikLimbs: [
        {
          id: 'leg',
          chain: ['thigh', 'shin'],
          endEffectorId: 'foot',
          pole: [1, 0, 0],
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
            [1, [0, 0, 0.25]],
          ]),
        ],
      },
    ],
  },
  [1, 0, 0],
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

import assert from 'node:assert/strict';
import { bakeClip } from '../../src/animation/bake';
import type { ClipSpec, Quat, RigJoint } from '../../src/animation/contract';
import {
  IDENTITY_QUAT,
  quatAngleDeg,
  quatFromEulerXyzDeg,
  rotateVec3ByQuat,
} from '../../src/animation/quat';
import { buildRigJointIndex, computeWorldTransforms } from '../../src/animation/rigIndex';
import type { Vec3 } from '../../src/model/identity';

type LocalPoseEntry = { readonly position: Vec3; readonly rotation: Quat };
type LocalPose = Readonly<Record<string, LocalPoseEntry>>;
type Mat4 = readonly number[];

/** These fixtures are unscaled: evaluate them with unit local scale. */
const unitScaled = (pose: LocalPose) =>
  Object.fromEntries(
    Object.entries(pose).map(([id, e]) => [id, { ...e, scale: [1, 1, 1] as Vec3 }]),
  );

const makeJoint = (id: string, parentId: string | null): RigJoint => ({
  id,
  parentId,
  role: 'root',
  channels: ['position', 'rotation'],
  restPosition: [0, 0, 0],
  restRotation: IDENTITY_QUAT,
  restScale: [1, 1, 1],
});

/** Independent 4x4 column-major matrix from position + unit quaternion. */
const mat4FromPosQuat = (p: Vec3, q: Quat): Mat4 => {
  const [x, y, z, w] = q;
  const xx = x * x;
  const yy = y * y;
  const zz = z * z;
  const xy = x * y;
  const xz = x * z;
  const yz = y * z;
  const wx = w * x;
  const wy = w * y;
  const wz = w * z;
  return [
    1 - 2 * (yy + zz),
    2 * (xy + wz),
    2 * (xz - wy),
    0,
    2 * (xy - wz),
    1 - 2 * (xx + zz),
    2 * (yz + wx),
    0,
    2 * (xz + wy),
    2 * (yz - wx),
    1 - 2 * (xx + yy),
    0,
    p[0],
    p[1],
    p[2],
    1,
  ];
};

const mulMat4 = (a: Mat4, b: Mat4): Mat4 => {
  const out = new Array<number>(16).fill(0);
  for (let col = 0; col < 4; col += 1) {
    for (let row = 0; row < 4; row += 1) {
      out[col * 4 + row] =
        a[0 * 4 + row]! * b[col * 4 + 0]! +
        a[1 * 4 + row]! * b[col * 4 + 1]! +
        a[2 * 4 + row]! * b[col * 4 + 2]! +
        a[3 * 4 + row]! * b[col * 4 + 3]!;
    }
  }
  return out;
};

const referenceWorldMatrices = (
  joints: readonly RigJoint[],
  pose: LocalPose,
): Map<string, Mat4> => {
  const byId = new Map<string, RigJoint>();
  for (const j of joints) if (!byId.has(j.id)) byId.set(j.id, j);
  const memo = new Map<string, Mat4>();
  const resolve = (id: string, visiting: Set<string>): Mat4 | null => {
    const hit = memo.get(id);
    if (hit) return hit;
    if (visiting.has(id)) return null;
    const joint = byId.get(id);
    const local = pose[id];
    if (!joint || !local) return null;
    const localM = mat4FromPosQuat(local.position, local.rotation);
    if (!joint.parentId) {
      memo.set(id, localM);
      return localM;
    }
    visiting.add(id);
    const parentM = resolve(joint.parentId, visiting);
    visiting.delete(id);
    const worldM = parentM ? mulMat4(parentM, localM) : localM;
    memo.set(id, worldM);
    return worldM;
  };
  for (const j of joints) resolve(j.id, new Set());
  return memo;
};

const assertMatchesMatrixReference = (
  joints: readonly RigJoint[],
  pose: LocalPose,
  label: string,
): void => {
  const index = buildRigJointIndex(joints);
  const actual = computeWorldTransforms(index, unitScaled(pose));
  const expected = referenceWorldMatrices(joints, pose);
  assert.equal(actual.size, expected.size, `${label}: world transform count mismatch`);
  for (const [id, m] of expected.entries()) {
    const got = actual.get(id);
    assert.ok(got, `${label}: missing joint ${id}`);
    assert.ok(Math.abs(got.pos[0] - m[12]!) < 1e-5, `${label}:${id} pos.x`);
    assert.ok(Math.abs(got.pos[1] - m[13]!) < 1e-5, `${label}:${id} pos.y`);
    assert.ok(Math.abs(got.pos[2] - m[14]!) < 1e-5, `${label}:${id} pos.z`);
    const probe: Vec3 = [1, 2, -3];
    const rotated = rotateVec3ByQuat(probe, got.quat);
    const matRotated: Vec3 = [
      m[0]! * probe[0] + m[4]! * probe[1] + m[8]! * probe[2],
      m[1]! * probe[0] + m[5]! * probe[1] + m[9]! * probe[2],
      m[2]! * probe[0] + m[6]! * probe[1] + m[10]! * probe[2],
    ];
    assert.ok(Math.abs(rotated[0] - matRotated[0]) < 1e-5, `${label}:${id} rot.x`);
    assert.ok(Math.abs(rotated[1] - matRotated[1]) < 1e-5, `${label}:${id} rot.y`);
    assert.ok(Math.abs(rotated[2] - matRotated[2]) < 1e-5, `${label}:${id} rot.z`);
  }
};

// 1. Flat rig with multiple roots and 90/180/270 degree rotations.
{
  const joints = [
    makeJoint('r0', null),
    makeJoint('r90', null),
    makeJoint('r180', null),
    makeJoint('r270', null),
  ];
  const pose: LocalPose = {
    r0: { position: [1, 2, 3], rotation: IDENTITY_QUAT },
    r90: { position: [-2, 0.5, 4], rotation: quatFromEulerXyzDeg([0, 90, 0]) },
    r180: {
      position: [0, -3, 1.5],
      rotation: quatFromEulerXyzDeg([0, 180, 0]),
    },
    r270: { position: [5, 1, -2], rotation: quatFromEulerXyzDeg([0, 270, 0]) },
  };
  assertMatchesMatrixReference(joints, pose, 'flat-rig');
}

// 2. Deep chain in reverse order (child listed before parent).
{
  const depth = 24;
  const joints: RigJoint[] = [];
  const pose: Record<string, LocalPoseEntry> = {};
  for (let i = depth - 1; i >= 0; i -= 1) {
    const id = `chain_${i}`;
    joints.push(makeJoint(id, i === 0 ? null : `chain_${i - 1}`));
    pose[id] = {
      position: [0.15 * ((i % 3) - 1), 0.4, 0.1 * ((i % 2) - 0.5)],
      rotation: quatFromEulerXyzDeg([i * 7 - 20, i * 11, i * 5 - 10]),
    };
  }
  assertMatchesMatrixReference(joints, pose, 'deep-reverse-chain');
}

// 3. Branching multi-limb rig (K >= 2 branches) with children listed before parents.
{
  const joints = [
    makeJoint('left_foot', 'left_knee'),
    makeJoint('right_foot', 'right_knee'),
    makeJoint('left_knee', 'left_hip'),
    makeJoint('right_knee', 'right_hip'),
    makeJoint('head', 'spine'),
    makeJoint('left_hip', 'pelvis'),
    makeJoint('right_hip', 'pelvis'),
    makeJoint('spine', 'pelvis'),
    makeJoint('pelvis', 'root'),
    makeJoint('root', null),
  ];
  const pose: LocalPose = {
    root: { position: [1, 0, -2], rotation: quatFromEulerXyzDeg([0, 90, 0]) },
    pelvis: {
      position: [0, 1, 0],
      rotation: quatFromEulerXyzDeg([10, -15, 5]),
    },
    spine: {
      position: [0, 0.6, 0],
      rotation: quatFromEulerXyzDeg([-12, 20, 0]),
    },
    head: {
      position: [0, 0.4, 0.05],
      rotation: quatFromEulerXyzDeg([15, -30, 8]),
    },
    left_hip: {
      position: [-0.2, -0.1, 0],
      rotation: quatFromEulerXyzDeg([35, 0, 10]),
    },
    left_knee: {
      position: [0, -0.5, 0],
      rotation: quatFromEulerXyzDeg([-45, 0, 0]),
    },
    left_foot: {
      position: [0, -0.5, 0.1],
      rotation: quatFromEulerXyzDeg([10, 0, 0]),
    },
    right_hip: {
      position: [0.2, -0.1, 0],
      rotation: quatFromEulerXyzDeg([-25, 0, -10]),
    },
    right_knee: {
      position: [0, -0.5, 0],
      rotation: quatFromEulerXyzDeg([-30, 0, 0]),
    },
    right_foot: {
      position: [0, -0.5, 0.1],
      rotation: quatFromEulerXyzDeg([5, 0, 0]),
    },
  };
  assertMatchesMatrixReference(joints, pose, 'branching-rig');
  const index = buildRigJointIndex(joints);
  assert.equal(index.childrenByParent.get('pelvis')?.length, 3);
  assert.equal(index.childrenByParent.get('left_knee')?.[0]?.id, 'left_foot');
}

// 4. Edge cases: missing parent, missing pose entry, cycles, self-cycle, duplicate id.
{
  const joints = [
    makeJoint('orphan', 'does_not_exist'),
    makeJoint('missing_pose_parent', null),
    makeJoint('child_of_missing_pose', 'missing_pose_parent'),
    makeJoint('cyc_a', 'cyc_b'),
    makeJoint('cyc_b', 'cyc_a'),
    makeJoint('cyc_tail', 'cyc_a'),
    makeJoint('self_cyc', 'self_cyc'),
    makeJoint('dup', null),
    makeJoint('dup', 'orphan'),
  ];
  const pose: LocalPose = {
    orphan: { position: [1, 2, 3], rotation: quatFromEulerXyzDeg([0, 90, 0]) },
    child_of_missing_pose: {
      position: [4, 5, 6],
      rotation: quatFromEulerXyzDeg([0, 0, 90]),
    },
    cyc_a: { position: [1, 0, 0], rotation: quatFromEulerXyzDeg([0, 90, 0]) },
    cyc_b: { position: [0, 2, 0], rotation: quatFromEulerXyzDeg([90, 0, 0]) },
    cyc_tail: {
      position: [0, 0, 3],
      rotation: quatFromEulerXyzDeg([0, 0, 45]),
    },
    self_cyc: {
      position: [2, 3, 4],
      rotation: quatFromEulerXyzDeg([0, 180, 0]),
    },
    dup: { position: [7, 8, 9], rotation: IDENTITY_QUAT },
  };
  assertMatchesMatrixReference(joints, pose, 'edge-cases');

  const index = buildRigJointIndex(joints);
  const world = computeWorldTransforms(index, unitScaled(pose));
  assert.equal(world.has('does_not_exist'), false);
  assert.equal(world.has('missing_pose_parent'), false);
  assert.deepEqual(world.get('dup')?.pos, [7, 8, 9]);
  assert.ok(quatAngleDeg(world.get('self_cyc')!.quat, pose['self_cyc']!.rotation) < 1e-4);
}

// 5. Deterministic O(N) scaling & index reuse across frames (no O(N^2) scans).
interface JointReadCounters {
  arrayReads: number;
  idReads: number;
}

const instrumentJoints = (
  rawJoints: readonly RigJoint[],
): {
  readonly joints: readonly RigJoint[];
  readonly counters: JointReadCounters;
} => {
  const counters: JointReadCounters = { arrayReads: 0, idReads: 0 };
  const trackedJoints = rawJoints.map(
    (joint) =>
      new Proxy(joint, {
        get(target, prop, receiver) {
          if (prop === 'id') counters.idReads += 1;
          return Reflect.get(target, prop, receiver);
        },
      }),
  );
  const joints = new Proxy(trackedJoints, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) {
        counters.arrayReads += 1;
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  return { joints, counters };
};

const makeJointAt = (id: string, parentId: string | null, restPosition: Vec3): RigJoint => ({
  ...makeJoint(id, parentId),
  restPosition,
});

const buildBakeScalingRig = (jointCount: number): readonly RigJoint[] => {
  const joints: RigJoint[] = [
    makeJointAt('pelvis', null, [0, 1, 0]),
    makeJointAt('thigh_l', 'pelvis', [-0.2, 0, 0]),
    makeJointAt('shin_l', 'thigh_l', [0, -0.5, 0]),
    makeJointAt('foot_l', 'shin_l', [0, -0.5, 0]),
    makeJointAt('tail_0', 'pelvis', [0, 0, 0.3]),
    makeJointAt('tail_1', 'tail_0', [0, 0, 0.3]),
  ];
  for (let i = joints.length; i < jointCount; i += 1) {
    const parentId = (i - 6) % 20 === 0 ? 'pelvis' : `extra_${i - 1}`;
    joints.push(makeJointAt(`extra_${i}`, parentId, [0, 0.1, 0]));
  }
  return joints;
};

const makeBakeClipSpec = (joints: readonly RigJoint[], includePasses: boolean): ClipSpec => ({
  id: 'rig_index_scale',
  name: 'rig_index_scale',
  duration: 0.05,
  fps: 30,
  loop: 'loop',
  rig: {
    joints,
    chains: [{ id: 'tail', joints: ['tail_0', 'tail_1'] }],
    ikLimbs: includePasses
      ? [
          {
            id: 'left_leg',
            chain: ['thigh_l', 'shin_l'],
            endEffectorId: 'foot_l',
            pole: [0, 0, -1],
            ground: 0,
            footLockWindows: [{ start: 0, end: 0.5 }],
          },
        ]
      : [],
  },
  layers: [
    {
      id: 'base',
      mode: 'base',
      tracks: [
        {
          jointId: 'pelvis',
          property: 'position',
          keys: [
            { time: 0, value: [0, 1, 0] },
            { time: 0.05, value: [0, 1.05, 0] },
          ],
        },
      ],
    },
  ],
  secondaries: includePasses
    ? [
        {
          id: 'tail_sec',
          targetKind: 'chain',
          targetId: 'tail',
          stiffness: 18,
          damping: 4,
        },
      ]
    : [],
});

// 5a. Index build + multi-frame computeWorldTransforms: zero per-frame joints array scans.
{
  const measureWorldTransforms = (jointCount: number, frameCount: number) => {
    const rawJoints: RigJoint[] = [];
    const basePose: Record<string, LocalPoseEntry> = {};
    for (let i = 0; i < jointCount; i += 1) {
      const parentId = i % 25 === 0 ? null : `j_${i - 1}`;
      const id = `j_${i}`;
      rawJoints.push(makeJoint(id, parentId));
      basePose[id] = {
        position: [0, 0.25, 0],
        rotation: quatFromEulerXyzDeg([0, (i * 13) % 360, 0]),
      };
    }
    const { joints, counters } = instrumentJoints(rawJoints);
    const index = buildRigJointIndex(joints);
    assert.equal(index.order.length, jointCount);
    assert.equal(index.byId.size, jointCount);
    const buildArrayReads = counters.arrayReads;
    const buildIdReads = counters.idReads;

    const scaledPose = unitScaled(basePose);
    for (let f = 0; f < frameCount; f += 1) {
      const world = computeWorldTransforms(index, scaledPose);
      assert.equal(world.size, jointCount);
    }
    return {
      buildArrayReads,
      buildIdReads,
      frameArrayReads: counters.arrayReads - buildArrayReads,
      frameIdReads: counters.idReads - buildIdReads,
    };
  };

  const frames = 5;
  const small = measureWorldTransforms(200, frames);
  const large = measureWorldTransforms(2000, frames);
  assert.equal(small.buildArrayReads, 2 * 200, 'expected 2 linear passes during index build');
  assert.equal(large.buildArrayReads, 2 * 2000, 'expected 2 linear passes during index build');
  assert.equal(
    small.frameArrayReads,
    0,
    'expected zero joints array reads during frame transforms',
  );
  assert.equal(
    large.frameArrayReads,
    0,
    'expected zero joints array reads during frame transforms',
  );
  assert.equal(small.frameIdReads, 2 * 200 * frames, 'expected O(N) joint.id reads per frame');
  assert.equal(large.frameIdReads, 2 * 2000 * frames, 'expected O(N) joint.id reads per frame');
  assert.equal(large.buildIdReads / small.buildIdReads, 10, 'expected linear O(N) build id reads');
  assert.equal(large.frameIdReads / small.frameIdReads, 10, 'expected linear O(N) frame id reads');
}

// 5b. End-to-end bakeClip with IK + secondary passes: O(N) joint scans across 10x rig size.
{
  const measureBake = (jointCount: number, includePasses: boolean) => {
    const { joints, counters } = instrumentJoints(buildBakeScalingRig(jointCount));
    const baked = bakeClip(makeBakeClipSpec(joints, includePasses));
    return {
      sampledFrames: baked.sampledFrames,
      arrayReads: counters.arrayReads,
      idReads: counters.idReads,
    };
  };

  const smallBase = measureBake(40, false);
  const smallFull = measureBake(40, true);
  const largeBase = measureBake(400, false);
  const largeFull = measureBake(400, true);

  assert.ok(smallFull.sampledFrames >= 6, 'expected multi-frame bakeClip sampling');
  assert.equal(
    smallFull.arrayReads,
    smallBase.arrayReads,
    'IK + secondary passes must perform zero joints array scans (N=40)',
  );
  assert.equal(
    largeFull.arrayReads,
    largeBase.arrayReads,
    'IK + secondary passes must perform zero joints array scans (N=400)',
  );
  assert.equal(
    largeFull.arrayReads / smallFull.arrayReads,
    10,
    'expected exact linear O(N) joints array reads across 10x rig size in bakeClip',
  );
  const smallDeltaIds = smallFull.idReads - smallBase.idReads;
  const largeDeltaIds = largeFull.idReads - largeBase.idReads;
  assert.ok(
    smallDeltaIds >= 4 * 40 * smallFull.sampledFrames &&
      smallDeltaIds <= 5 * 40 * smallFull.sampledFrames,
    `expected O(N*F) IK+secondary joint.id reads (N=40), got ${smallDeltaIds}`,
  );
  assert.ok(
    largeDeltaIds >= 4 * 400 * largeFull.sampledFrames &&
      largeDeltaIds <= 5 * 400 * largeFull.sampledFrames,
    `expected O(N*F) IK+secondary joint.id reads (N=400), got ${largeDeltaIds}`,
  );
}

import assert from 'node:assert/strict';
import { decimateQuatSamples, decimateVec3Samples } from '../../src/animation/bake';
import { pinDeathAnimationsToGround } from '../../src/animation/deathPin';
import {
  sampleComposedNumericTransformChannel,
  sampleComposedQuaternionChannel,
} from '../../src/animation/numericChannel';
import { quatFromEulerXyzDeg } from '../../src/animation/quat';
import type { ChannelId, ClipId, EntityId, KeyframeId, Vec3 } from '../../src/model/identity';
import type { AnimationClip } from '../../src/model/motion';
import type { BoneNode, PlaneNode } from '../../src/model/scene';

const FACE_OFF = { enabled: false, textureId: null } as const;
const IDENTITY_XFORM = {
  position: [0, 0, 0] as Vec3,
  pivot: [0, 0, 0] as Vec3,
  rotation: [0, 0, 0] as Vec3,
  scale: [1, 1, 1] as Vec3,
};

const makeBone = (
  id: string,
  parentId: string | null,
  pivot: Vec3,
  binding: Partial<BoneNode>,
): BoneNode => ({
  ...binding,
  id: id as EntityId,
  name: id,
  kind: 'bone',
  parentId: parentId as EntityId | null,
  visible: true,
  transform: { ...IDENTITY_XFORM, pivot },
});

const makePlane = (
  id: string,
  parentId: string,
  size: readonly [number, number],
  pivot: Vec3,
  position: Vec3,
): PlaneNode => ({
  id: id as EntityId,
  name: id,
  kind: 'plane',
  parentId: parentId as EntityId,
  visible: true,
  size,
  basis: { uAxis: [1, 0, 0], vAxis: [0, 1, 0], normal: [0, 0, 1], orientation: 'normal' },
  sidedness: 'double',
  coverageId: 'body',
  faces: { front: FACE_OFF, back: FACE_OFF },
  transform: { ...IDENTITY_XFORM, position, pivot },
});

const kf = (
  id: string,
  timeSeconds: number,
  value: Vec3,
  interpolation: 'step' | 'linear' = 'linear',
) => ({ id: id as KeyframeId, timeSeconds, value, interpolation });

// 1. STEP interpolation boundaries on pelvis.position X/Z are preserved without linear smearing.
{
  const pelvisBone = makeBone('pelvis', null, [0, 4, 0], { role: 'hips' });
  const basisPlane = makePlane('chest_box', 'pelvis', [4, 6], [0, 4, 0], [0, 4, 0]);
  const stepDeathClip: AnimationClip = {
    id: 'step_death' as ClipId,
    name: 'quad_death',
    durationSeconds: 1.0,
    fps: 30,
    loop: 'hold_on_last_frame',
    triggers: {},
    channels: {
      pelvis_pos: {
        id: 'pelvis_pos' as ChannelId,
        targetNodeId: pelvisBone.id,
        property: 'position',
        keys: [
          kf('s0', 0, [0, 8, 0], 'step'),
          kf('s1', 0.5, [6, -1, 4]),
          kf('s2', 1.0, [6, -1, 4]),
        ],
      },
    },
  };
  const pinnedStep = pinDeathAnimationsToGround(
    [pelvisBone],
    [basisPlane],
    { step_death: stepDeathClip },
    { step_death: 'collapse' },
    decimateVec3Samples,
    decimateQuatSamples,
  );
  const pinnedStepCh = pinnedStep.step_death!.channels.pelvis_pos!;
  assert.ok(pinnedStepCh.keys.some((k) => k.interpolation === 'step'));
  const midHold = sampleComposedNumericTransformChannel(pinnedStepCh, 0.48, {
    restValue: [0, 0, 0],
  });
  const afterJump = sampleComposedNumericTransformChannel(pinnedStepCh, 0.5, {
    restValue: [0, 0, 0],
  });
  assert.ok(midHold && Math.abs(midHold[0]) < 1e-5 && Math.abs(midHold[2]) < 1e-5);
  assert.ok(afterJump && Math.abs(afterJump[0] - 6) < 1e-5 && Math.abs(afterJump[2] - 4) < 1e-5);
}

// 2. STEP interpolation boundaries on limb rotation channels preserve exact authored jump times after Stage 2 sprawl.
{
  const torso = makeBone('pelvis', null, [0, 3, 0], { role: 'hips' });
  const arm = makeBone('right_arm', 'pelvis', [1, 3, 0], {
    role: 'upper_limb',
    limb: 'arm',
    side: 'right',
  });
  const torsoBox = makePlane('chest_box', 'pelvis', [2, 2], [0, 3, 0], [0, 3, 0]);
  const armBox = makePlane('arm_box', 'right_arm', [1, 3], [1, 3, 0], [1, 1.5, 0]);
  const rotStepClip: AnimationClip = {
    id: 'rot_step_death' as ClipId,
    name: 'topple',
    durationSeconds: 1.0,
    fps: 30,
    loop: 'hold_on_last_frame',
    triggers: {},
    channels: {
      pelvis_pos: {
        id: 'pelvis_pos' as ChannelId,
        targetNodeId: torso.id,
        property: 'position',
        keys: [kf('p0', 0, [0, 0, 0]), kf('p1', 0.25, [0, -2, 0]), kf('p2', 1, [0, -2, 0])],
      },
      arm_rot: {
        id: 'arm_rot' as ChannelId,
        targetNodeId: arm.id,
        property: 'rotation',
        rotationSpace: 'bone',
        keys: [kf('a0', 0, [90, 0, 0], 'step'), kf('a1', 0.505, [0, 0, 0]), kf('a2', 1, [0, 0, 0])],
      },
    },
  };
  const pinnedRotStep = pinDeathAnimationsToGround(
    [torso, arm],
    [torsoBox, armBox],
    { rot_step_death: rotStepClip },
    { rot_step_death: 'collapse' },
    decimateVec3Samples,
    decimateQuatSamples,
  );
  const resampledArm = pinnedRotStep.rot_step_death!.channels.arm_rot!;
  assert.ok(
    resampledArm.keys.some((k) => k.interpolation === 'step'),
    'STEP key must be preserved on Stage 2 sprawled rotation channel',
  );
  assert.ok(
    resampledArm.keys.some((k) => Math.abs(k.timeSeconds - 0.505) < 1e-5),
    `exact 0.505s STEP target time must stay, got keys: ${resampledArm.keys.map((k) => k.timeSeconds).join(', ')}`,
  );
  const expectedPreQ = quatFromEulerXyzDeg([90, 0, 0]);
  const preStepQ = sampleComposedQuaternionChannel(resampledArm, 0.504);
  const postStepQ = sampleComposedQuaternionChannel(resampledArm, 0.505);
  assert.ok(
    preStepQ &&
      Math.abs(preStepQ[0] - expectedPreQ[0]) < 1e-3 &&
      Math.abs(preStepQ[3] - expectedPreQ[3]) < 1e-3,
    `pre-step rotation drifted at t=0.504: ${preStepQ}`,
  );
  assert.ok(
    postStepQ && Math.abs(postStepQ[0] - expectedPreQ[0]) > 0.5,
    `expected Stage 2 sprawled jump at t=0.505s, got ${postStepQ}`,
  );
}

console.log('death pin step preservation ok');

import assert from 'node:assert/strict';
import type { Quat } from '../../src/animation/contract';
import { sampleComposedQuaternionChannel } from '../../src/animation/numericChannel';
import { mulQuat, quatAngleDeg, quatFromEulerXyzDeg, slerpQuat } from '../../src/animation/quat';
import {
  buildChannelLookup,
  collectClipSampleTimes,
  poseBonesAt,
} from '../../src/audit/model/poseObb';
import { checkWeaponForwardInStanceClips } from '../../src/audit/model/weaponGripAxis';
import type { CompiledModel } from '../../src/model/compiled';
import type { ChannelId, ClipId, EntityId, KeyframeId, Vec3 } from '../../src/model/identity';
import type { AnimationClip, TransformChannel } from '../../src/model/motion';
import type { BoneNode, SceneNode } from '../../src/model/scene';

const makeBone = (id: string, rotation: Vec3 = [0, 0, 0]): BoneNode => ({
  id: id as EntityId,
  name: id,
  kind: 'bone',
  parentId: null,
  visible: true,
  transform: { position: [0, 0, 0], pivot: [0, 0, 0], rotation, scale: [1, 1, 1] },
});

const assertQuatClose = (actual: Quat, expected: Quat, label: string, tolDeg = 1e-4) => {
  const angle = quatAngleDeg(actual, expected);
  assert.ok(angle <= tolDeg, `${label}: angle ${angle}deg > ${tolDeg}deg`);
};

// Smooth/catmullrom quaternion sampling and mixed/Euler-backed keys match canonical evaluation.
{
  const restEuler: Vec3 = [15, -20, 10];
  const nodes: Record<string, SceneNode> = { arm: makeBone('arm', restEuler) };
  const qA = quatFromEulerXyzDeg([0, 0, 0]);
  const qB = quatFromEulerXyzDeg([0, 90, 0]);
  const qC = quatFromEulerXyzDeg([90, 90, 0]);

  const smoothCh: TransformChannel = {
    id: 'arm_smooth' as ChannelId,
    targetNodeId: 'arm' as EntityId,
    property: 'rotation',
    keys: [
      {
        id: 's0' as KeyframeId,
        timeSeconds: 0,
        value: [0, 0, 0],
        quaternion: qA,
        interpolation: 'catmullrom',
      },
      {
        id: 's1' as KeyframeId,
        timeSeconds: 0.5,
        value: [0, 90, 0],
        quaternion: qB,
        interpolation: 'catmullrom',
      },
      {
        id: 's2' as KeyframeId,
        timeSeconds: 1,
        value: [90, 90, 0],
        quaternion: qC,
        interpolation: 'catmullrom',
      },
    ],
  };
  const smoothClip: AnimationClip = {
    id: 'smooth_clip' as ClipId,
    name: 'smooth_clip',
    durationSeconds: 1,
    fps: 24,
    loop: 'once',
    channels: { arm_smooth: smoothCh },
    triggers: {},
  };
  const smoothMap = buildChannelLookup(smoothClip);
  const restQ = quatFromEulerXyzDeg(restEuler);
  for (const t of [0.25, 0.5, 0.75]) {
    const canonical = sampleComposedQuaternionChannel(smoothCh, t, restEuler)!;
    const posed = poseBonesAt(nodes, smoothMap, t).get('arm')!.quat;
    assertQuatClose(posed, canonical, `smooth@${t}`);
  }
  const naiveSlerp = slerpQuat(qA, qB, 0.5);
  const posedMid = poseBonesAt(nodes, smoothMap, 0.25).get('arm')!.quat;
  assert.ok(
    quatAngleDeg(posedMid, mulQuat(restQ, naiveSlerp)) > 1,
    'smooth catmullrom quaternion sampling uses Hermite, not forced linear SLERP',
  );

  // Mixed partial quaternion + Euler-backed key must convert Euler instead of substituting identity.
  const mixedCh: TransformChannel = {
    id: 'arm_mixed' as ChannelId,
    targetNodeId: 'arm' as EntityId,
    property: 'rotation',
    keys: [
      {
        id: 'm0' as KeyframeId,
        timeSeconds: 0,
        value: [0, 0, 0],
        quaternion: qA,
        interpolation: 'linear',
      },
      { id: 'm1' as KeyframeId, timeSeconds: 0.5, value: [0, 90, 0], interpolation: 'linear' },
      {
        id: 'm2' as KeyframeId,
        timeSeconds: 1,
        value: [90, 90, 0],
        quaternion: qC,
        interpolation: 'linear',
      },
    ],
  };
  const mixedClip: AnimationClip = {
    id: 'mixed_clip' as ClipId,
    name: 'mixed_clip',
    durationSeconds: 1,
    fps: 24,
    loop: 'once',
    channels: { arm_mixed: mixedCh },
    triggers: {},
  };
  const mixedMap = buildChannelLookup(mixedClip);
  for (const t of [0.25, 0.5, 0.75]) {
    const canonical = sampleComposedQuaternionChannel(mixedCh, t, restEuler)!;
    const posed = poseBonesAt(nodes, mixedMap, t).get('arm')!.quat;
    assertQuatClose(posed, canonical, `mixed@${t}`);
  }
  assert.ok(
    quatAngleDeg(poseBonesAt(nodes, mixedMap, 0.5).get('arm')!.quat, restQ) > 80,
    'missing quaternion on mixed key converts Euler rather than collapsing to identity',
  );
}

// Real audit consumer prepares unfrozen source channels once across all clip timestamps.
{
  const weaponBone = makeBone('weapon');
  const reads = [0, 0, 0];
  const rawKeys = [
    {
      id: 'w0' as KeyframeId,
      timeSeconds: 0,
      value: [0, 0, 15] as Vec3,
      quaternion: quatFromEulerXyzDeg([0, 0, 15]),
      interpolation: 'linear' as const,
    },
    {
      id: 'w1' as KeyframeId,
      timeSeconds: 0.5,
      value: [0, 0, -20] as Vec3,
      quaternion: quatFromEulerXyzDeg([0, 0, -20]),
      interpolation: 'catmullrom' as const,
    },
    {
      id: 'w2' as KeyframeId,
      timeSeconds: 1,
      value: [0, 0, 15] as Vec3,
      quaternion: quatFromEulerXyzDeg([0, 0, 15]),
      interpolation: 'linear' as const,
    },
  ];
  const proxiedKeys = rawKeys.map(
    (k, i) =>
      new Proxy(k, {
        get(target, prop, receiver) {
          if (prop === 'quaternion') reads[i]! += 1;
          return Reflect.get(target, prop, receiver);
        },
      }),
  );
  const idleClip: AnimationClip = {
    id: 'idle' as ClipId,
    name: 'idle',
    purpose: 'aim_rest',
    durationSeconds: 1,
    fps: 24,
    loop: 'loop',
    channels: {
      weapon_rot: {
        id: 'weapon_rot' as ChannelId,
        targetNodeId: 'weapon' as EntityId,
        property: 'rotation',
        keys: proxiedKeys,
      },
    },
    triggers: {},
  };
  assert.ok(
    collectClipSampleTimes(idleClip).length >= 12,
    'audit loop evaluates multiple timestamps',
  );
  const model: CompiledModel = {
    id: 'audit-prep-model',
    name: 'audit-prep-model',
    forward: 'north',
    profile: 'creature',
    textureDensity: 16,
    textureResolution: [64, 64],
    scene: { nodes: { weapon: weaponBone }, roots: ['weapon' as EntityId] },
    textures: {},
    animations: { idle: idleClip },
  };
  const issue = checkWeaponForwardInStanceClips(model, [
    { bone: weaponBone, fromPort: 'hand_r', toPort: 'grip' },
  ]);
  assert.equal(issue, null);
  assert.deepEqual(
    reads,
    [1, 1, 1],
    'real audit consumer prepares each unfrozen quaternion key once across all timestamps',
  );
}

console.log('posed OBB quaternion sampling ok');

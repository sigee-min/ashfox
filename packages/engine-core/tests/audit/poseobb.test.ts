import assert from 'node:assert/strict';
import type { BakedChannel, BakedClip, Quat, RigJoint } from '../../src/animation/contract';
import {
  sampleBakedQuatChannel,
  sampleBakedVec3Channel,
  sampleComposedNumericTransformChannel,
  sampleComposedQuaternionChannel,
} from '../../src/animation/numericChannel';
import { quatAngleDeg, quatFromEulerXyzDeg, slerpQuat } from '../../src/animation/quat';
import { evaluateMotionQuality } from '../../src/audit/model/motion';
import { resolveBakedJointWorld, type WorldPose } from '../../src/audit/model/motionDeathGate';
import {
  buildChannelLookup,
  poseBonesAt,
  transformObb,
  type PosedTransform,
} from '../../src/audit/model/poseObb';
import { buildObbFromBasisPoints, type AuditObb } from '../../src/audit/model/primObb';
import { obbsTouchWithin } from '../../src/audit/model/silhouette';
import { parseGlbContainer, readExportAdapterInput } from '../../src';
import { compileProjectBundleResolved } from '../../src/export/pipeline/compile';
import { canonicalTextureBytes } from '../../src/export/texture';
import type { ChannelId, ClipId, EntityId, KeyframeId, Vec3 } from '../../src/model/identity';
import type { AnimationClip, TransformChannel } from '../../src/model/motion';
import type { BoneNode, SceneNode } from '../../src/model/scene';
import { exportProject } from '../export/fixture';

const EPS = 1e-9;
const QUARTER_TURN_Z: Quat = [0, 0, Math.SQRT1_2, Math.SQRT1_2];
const IDENTITY: Quat = [0, 0, 0, 1];

const box = (id: string, parentId: string | null, min: Vec3, max: Vec3): AuditObb =>
  buildObbFromBasisPoints(
    id,
    parentId,
    min,
    [max[0], min[1], min[2]],
    [min[0], max[1], min[2]],
    [min[0], min[1], max[2]],
    false,
    false,
    false,
    true,
  );

const assertVecClose = (actual: readonly number[], expected: readonly number[], label: string) => {
  assert.equal(actual.length, expected.length, label);
  actual.forEach((v, i) =>
    assert.ok(Math.abs(v - expected[i]!) < EPS, `${label}[${i}]: ${v} != ${expected[i]}`),
  );
};

const sortedCorners = (obb: AuditObb): number[][] =>
  obb.corners
    .map((c) => [...c].map((v) => Math.round(v * 1e6) / 1e6 || 0))
    .sort((a, b) => a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!);

const restWorld = new Map<string, PosedTransform>([
  ['bone', { pos: [0, 0, 0], quat: IDENTITY, scale: [1, 1, 1] }],
]);

// 1. Rotate a 4x1x1 box 90 degrees about Z and translate it: the derived bounds follow the pose.
{
  const posedWorld = new Map<string, PosedTransform>([
    ['bone', { pos: [10, 0, 0], quat: QUARTER_TURN_Z, scale: [1, 1, 1] }],
  ]);
  const posed = transformObb(box('arm', 'bone', [0, 0, 0], [4, 1, 1]), restWorld, posedWorld);
  const expected = box('arm', 'bone', [9, 0, 0], [10, 4, 1]);
  assertVecClose(posed.center, [9.5, 2, 0.5], 'center');
  assertVecClose(posed.aabbMin, expected.aabbMin, 'aabbMin');
  assertVecClose(posed.aabbMax, expected.aabbMax, 'aabbMax');
  assert.deepEqual(sortedCorners(posed), sortedCorners(expected));
  assert.ok(Math.abs(posed.volume - 4) < EPS, `volume ${posed.volume}`);
}

// 2. A posed scale change rescales the volume as 8 * product(half).
{
  const posedWorld = new Map<string, PosedTransform>([
    ['bone', { pos: [0, 0, 0], quat: IDENTITY, scale: [2, 1, 1] }],
  ]);
  const posed = transformObb(box('arm', 'bone', [0, 0, 0], [4, 1, 1]), restWorld, posedWorld);
  assertVecClose(posed.aabbMin, [0, 0, 0], 'scaled aabbMin');
  assertVecClose(posed.aabbMax, [8, 1, 1], 'scaled aabbMax');
  assert.ok(Math.abs(posed.volume - 8) < EPS, `scaled volume ${posed.volume}`);
}

// 3. Contact tests on posed boxes use the posed bounds, not the rest-pose bounds.
{
  const posedWorld = new Map<string, PosedTransform>([
    ['bone', { pos: [10, 0, 0], quat: QUARTER_TURN_Z, scale: [1, 1, 1] }],
  ]);
  const posed = transformObb(box('arm', 'bone', [0, 0, 0], [4, 1, 1]), restWorld, posedWorld);
  const nearPosed = box('hand', null, [9, 4, 0], [10, 5, 1]);
  const nearRest = box('rest', null, [4, 0, 0], [5, 1, 1]);
  assert.equal(obbsTouchWithin(posed, nearPosed, 0.05), true);
  assert.equal(obbsTouchWithin(posed, nearRest, 0.05), false);
}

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

const readGltfStepQuat = (glbBytes: Uint8Array, timeSeconds: number): Quat => {
  const glb = parseGlbContainer<{
    animations?: { samplers: { input: number; output: number; interpolation: string }[] }[];
    accessors: {
      bufferView: number;
      byteOffset?: number;
      componentType: number;
      normalized?: boolean;
      count: number;
      type: string;
    }[];
    bufferViews: { byteOffset?: number; byteLength: number }[];
  }>(glbBytes);
  assert.ok(glb && glb.binChunk);
  const sampler = glb.gltf.animations![0]!.samplers[0]!;
  assert.equal(sampler.interpolation, 'STEP');
  const view = new DataView(glb.binChunk.buffer, glb.binChunk.byteOffset, glb.binChunk.byteLength);
  const readAccessor = (accIdx: number): number[] => {
    const acc = glb.gltf.accessors[accIdx]!;
    const bv = glb.gltf.bufferViews[acc.bufferView]!;
    const start = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
    const comps = acc.type === 'VEC4' ? 4 : 1;
    const total = acc.count * comps;
    const out: number[] = [];
    for (let i = 0; i < total; i += 1) {
      if (acc.componentType === 5126) out.push(view.getFloat32(start + i * 4, true));
      else if (acc.componentType === 5122) out.push(view.getInt16(start + i * 2, true) / 32767);
      else throw new Error(`Unsupported accessor componentType ${acc.componentType}`);
    }
    return out;
  };
  const times = readAccessor(sampler.input);
  const vals = readAccessor(sampler.output);
  let idx = 0;
  for (let i = 0; i < times.length; i += 1) {
    if (times[i]! <= timeSeconds) idx = i;
  }
  const base = idx * 4;
  return [vals[base]!, vals[base + 1]!, vals[base + 2]!, vals[base + 3]!];
};

// 4. Canonical, audit (poseObb, motion, motionDeathGate), and native GLB agree before/at/after interior STEP.
{
  const q0 = quatFromEulerXyzDeg([0, 0, 0]);
  const q1 = quatFromEulerXyzDeg([0, 90, 0]);
  const q2 = quatFromEulerXyzDeg([0, 180, 0]);
  const nodes: Record<string, SceneNode> = { root: makeBone('root') };
  const rotCh: TransformChannel = {
    id: 'root_rot' as ChannelId,
    targetNodeId: 'root' as EntityId,
    property: 'rotation',
    keys: [
      {
        id: 'k0' as KeyframeId,
        timeSeconds: 0,
        value: [0, 0, 0],
        quaternion: q0,
        interpolation: 'step',
      },
      {
        id: 'k1' as KeyframeId,
        timeSeconds: 0.5,
        value: [0, 90, 0],
        quaternion: q1,
        interpolation: 'step',
      },
      {
        id: 'k2' as KeyframeId,
        timeSeconds: 1,
        value: [0, 180, 0],
        quaternion: q2,
        interpolation: 'step',
      },
    ],
  };
  const posCh: TransformChannel = {
    id: 'root_pos' as ChannelId,
    targetNodeId: 'root' as EntityId,
    property: 'position',
    keys: [
      { id: 'p0' as KeyframeId, timeSeconds: 0, value: [0, 0, 0], interpolation: 'step' },
      { id: 'p1' as KeyframeId, timeSeconds: 0.5, value: [4, 0, 0], interpolation: 'step' },
      { id: 'p2' as KeyframeId, timeSeconds: 1, value: [8, 0, 0], interpolation: 'step' },
    ],
  };
  const clip: AnimationClip = {
    id: 'step_clip' as ClipId,
    name: 'step_clip',
    durationSeconds: 1,
    fps: 20,
    loop: 'once',
    channels: { root_rot: rotCh, root_pos: posCh },
    triggers: {},
  };
  const chMap = buildChannelLookup(clip);

  const bakedRot: BakedChannel = {
    jointId: 'root',
    property: 'rotation',
    keys: [
      { time: 0, value: q0, interpolation: 'step' },
      { time: 0.5, value: q1, interpolation: 'step' },
      { time: 1, value: q2, interpolation: 'step' },
    ],
  };
  const bakedPos: BakedChannel = {
    jointId: 'root',
    property: 'position',
    keys: [
      { time: 0, value: [0, 0, 0], interpolation: 'step' },
      { time: 0.5, value: [4, 0, 0], interpolation: 'step' },
      { time: 1, value: [8, 0, 0], interpolation: 'step' },
    ],
  };
  const rigJoint: RigJoint = {
    id: 'root',
    parentId: null,
    role: 'root',
    channels: ['position', 'rotation'],
    restPosition: [0, 0, 0],
    restRotation: IDENTITY,
    restScale: [1, 1, 1],
  };
  const jointMap = new Map([['root', rigJoint]]);
  const bakedChMap = new Map<string, BakedChannel>([
    ['root:rotation', bakedRot],
    ['root:position', bakedPos],
  ]);

  const glbSrc = `ashfox 1
model wolf {
  rig contract Rig {
    handedness = right;
    joint root { parent = none; role = root; channels = rotation; }
  }
  skeleton Skel implements Rig { bind root { parent_origin = (0u, 0u, 0u); } }
  surface contract Skin { chart body box { coverage = opaque; } material = opaque; }
  surface skin : Skin {
    material = opaque;
    texture atlas {
      atlas = (16px, 16px); density = 1; background = m; background_alpha = 255;
      palette { m = (#606870, #808890, #a0a8b0); }
      chart body box { fill = m; grain = none; }
    }
  }
  component Body {
    requires rig r : Rig; requires surface s : Skin;
    bind bone root to r.root;
    geometry { bone root { cube c { origin = (-1u, 0u, -1u); size = (2u, 2u, 2u); surface = s.body; } } }
  }
  motion step_clip for Rig {
    duration = 1.0s; fps = 20; loop = once; rest_relative = true;
    track root.rotation {
      key 0.0s = (0deg, 0deg, 0deg) step;
      key 0.5s = (0deg, 90deg, 0deg) step;
      key 1.0s = (0deg, 180deg, 0deg) step;
    }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = Skel;
  motions = [step_clip];
  use Body { r = Rig; s = skin; }
}`;
  const glbProject = exportProject(glbSrc, 'step-glb');
  const glbTextures = new Map(
    Object.values(glbProject.document.textures).map((t) => [
      t.source.key,
      { bytes: canonicalTextureBytes(glbProject.document, t), contentType: t.source.contentType },
    ]),
  );
  const pendingGlb = compileProjectBundleResolved(
    glbProject,
    readExportAdapterInput({ target: 'glb', modelPath: 'step_glb' }),
    { resolveBlob: async (blob) => glbTextures.get(blob.key) ?? null },
  ).then((bundle) => {
    const glbFile = bundle.files.find((f) => f.kind === 'binary' && f.path.endsWith('.glb'));
    assert.ok(glbFile?.kind === 'binary');
    for (const [t, expectedQ] of [
      [0.5 - 1e-4, q0],
      [0.5, q1],
      [0.5 + 1e-4, q1],
    ] as const) {
      assertQuatClose(readGltfStepQuat(glbFile.data, t), expectedQ, `glb@${t}`, 1e-2);
    }
  });

  for (const [t, expectedQ, expectedPos] of [
    [0.5 - 1e-4, q0, [0, 0, 0] as Vec3],
    [0.5, q1, [4, 0, 0] as Vec3],
    [0.5 + 1e-4, q1, [4, 0, 0] as Vec3],
  ] as const) {
    const canonicalQ = sampleComposedQuaternionChannel(rotCh, t, [0, 0, 0])!;
    const canonicalPos = sampleComposedNumericTransformChannel(posCh, t, { restValue: [0, 0, 0] })!;
    const obbPose = poseBonesAt(nodes, chMap, t).get('root')!;
    const bakedWorld = resolveBakedJointWorld(
      'root',
      jointMap,
      bakedChMap,
      t,
      new Map<string, WorldPose>(),
      new Set(),
    );

    assertQuatClose(canonicalQ, expectedQ, `canonical@${t}`);
    assertQuatClose(obbPose.quat, canonicalQ, `poseObb@${t}`);
    assertQuatClose(bakedWorld.quat, canonicalQ, `motionDeathGate@${t}`);
    assertQuatClose(sampleBakedQuatChannel(bakedRot, t), canonicalQ, `bakedQuat@${t}`);

    assertVecClose(canonicalPos, expectedPos, `canonicalPos@${t}`);
    assertVecClose(obbPose.pos, canonicalPos, `poseObbPos@${t}`);
    assertVecClose(bakedWorld.pos, canonicalPos, `motionDeathGatePos@${t}`);
    assertVecClose(sampleBakedVec3Channel(bakedPos, t, [0, 0, 0]), canonicalPos, `bakedPos@${t}`);
  }

  // motion.ts evaluates baked STEP clip cleanly through the shared sampler.
  const bakedClip: BakedClip = {
    id: 'step_clip',
    name: 'step_clip',
    duration: 1,
    fps: 20,
    loop: 'once',
    channels: [bakedRot, bakedPos],
    cues: [],
    sampledFrames: 3,
  };
  const motionReport = evaluateMotionQuality({ clips: [bakedClip], joints: [rigJoint] });
  const timingMetric = motionReport.metrics.find((m) => m.id === 'motion.timingContrast');
  assert.ok(timingMetric && timingMetric.value > 0, 'motion audit observes interior STEP jump');
  const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
    .__ashfoxEngineTestPromises;
  if (Array.isArray(bucket)) bucket.push(pendingGlb);
}

// 5. Smooth/catmullrom quaternion sampling and mixed/Euler-backed keys match canonical evaluation.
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
  const canonicalMid = sampleComposedQuaternionChannel(smoothCh, 0.25, restEuler)!;
  assertQuatClose(posedMid, canonicalMid, 'smooth mid agrees with canonical Hermite');
  assert.ok(
    quatAngleDeg(posedMid, [
      restQ[3] * naiveSlerp[0] +
        restQ[0] * naiveSlerp[3] +
        restQ[1] * naiveSlerp[2] -
        restQ[2] * naiveSlerp[1],
      restQ[3] * naiveSlerp[1] -
        restQ[0] * naiveSlerp[2] +
        restQ[1] * naiveSlerp[3] +
        restQ[2] * naiveSlerp[0],
      restQ[3] * naiveSlerp[2] +
        restQ[0] * naiveSlerp[1] -
        restQ[1] * naiveSlerp[0] +
        restQ[2] * naiveSlerp[3],
      restQ[3] * naiveSlerp[3] -
        restQ[0] * naiveSlerp[0] -
        restQ[1] * naiveSlerp[1] -
        restQ[2] * naiveSlerp[2],
    ]) > 1,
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

console.log('posed OBB bounds ok');

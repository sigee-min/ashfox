import assert from 'node:assert/strict';
import { parseGlbContainer, readExportAdapterInput } from '../../src';
import type { BakedChannel, BakedClip, Quat, RigJoint } from '../../src/animation/contract';
import {
  prepareBakedChannels,
  sampleComposedNumericTransformChannel,
  sampleComposedQuaternionChannel,
} from '../../src/animation/numericChannel';
import { mulQuat, quatAngleDeg, quatFromEulerXyzDeg, slerpQuat } from '../../src/animation/quat';
import { composeWorldPose, worldPoseFromTrs } from '../../src/animation/worldPose';
import { obbCornersAndBounds, type AuditObb } from '../../src/audit/model/geometry';
import { evaluateMotionQuality } from '../../src/audit/model/motion';
import { prepareBakedWorldSampler } from '../../src/audit/model/motionDeathGate';
import {
  buildChannelLookup,
  collectClipSampleTimes,
  poseBonesAt,
  transformObb,
  type PosedTransform,
} from '../../src/audit/model/poseObb';
import { obbPenetrationDepth, obbsTouchWithin } from '../../src/audit/model/shearedBox';
import { checkWeaponForwardInStanceClips } from '../../src/audit/model/weaponGripAxis';
import type { GltfDocument } from '../../src/export/targets/gltf/contract';
import { exportGltfResolved } from '../../src/export/targets/gltf/exporter';
import { canonicalTextureBytes } from '../../src/export/texture';
import { length3, normalize3, sub3 } from '../../src/math/vec3';
import type { CompiledModel } from '../../src/model/compiled';
import type { ChannelId, ClipId, EntityId, KeyframeId, Vec3 } from '../../src/model/identity';
import type { AnimationClip, TransformChannel } from '../../src/model/motion';
import type { BoneNode, SceneNode } from '../../src/model/scene';
import { exportProject } from '../export/fixture';
import { registerTest } from '../support/pending';

const EPS = 1e-9;
const QUARTER_TURN_Z: Quat = [0, 0, Math.SQRT1_2, Math.SQRT1_2];
const IDENTITY: Quat = [0, 0, 0, 1];

const box = (id: string, parentId: string | null, min: Vec3, max: Vec3): AuditObb => {
  const p000 = min;
  const vx = sub3([max[0], min[1], min[2]], p000);
  const vy = sub3([min[0], max[1], min[2]], p000);
  const vz = sub3([min[0], min[1], max[2]], p000);
  const half: Vec3 = [length3(vx) * 0.5, length3(vy) * 0.5, length3(vz) * 0.5];
  const center: Vec3 = [
    p000[0] + (vx[0] + vy[0] + vz[0]) * 0.5,
    p000[1] + (vx[1] + vy[1] + vz[1]) * 0.5,
    p000[2] + (vx[2] + vy[2] + vz[2]) * 0.5,
  ];
  const { corners, aabbMin, aabbMax } = obbCornersAndBounds(p000, vx, vy, vz);
  return {
    nodeId: id,
    parentId,
    center,
    half,
    ax: normalize3(vx),
    ay: normalize3(vy),
    az: normalize3(vz),
    corners,
    aabbMin,
    aabbMax,
    volume: Math.max(0, half[0] * half[1] * half[2] * 8),
    angled: false,
    isPlane: false,
    solidPlane: false,
    opaque: true,
  };
};

const assertVecClose = (actual: readonly number[], expected: readonly number[], label: string) => {
  assert.equal(actual.length, expected.length, label);
  actual.forEach((v, i) =>
    assert.ok(Math.abs(v - expected[i]!) < EPS, `${label}[${i}]: ${v} != ${expected[i]}`),
  );
};

const assertQuatClose = (actual: Quat, expected: Quat, label: string, tolDeg = 1e-4) => {
  const angle = quatAngleDeg(actual, expected);
  assert.ok(angle <= tolDeg, `${label}: angle ${angle}deg > ${tolDeg}deg`);
};

const sortedCorners = (obb: AuditObb): number[][] =>
  obb.corners
    .map((c) => [...c].map((v) => Math.round(v * 1e6) / 1e6 || 0))
    .sort((a, b) => a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!);

const makeBone = (id: string, rotation: Vec3 = [0, 0, 0]): BoneNode => ({
  id: id as EntityId,
  name: id,
  kind: 'bone',
  parentId: null,
  visible: true,
  transform: { position: [0, 0, 0], pivot: [0, 0, 0], rotation, scale: [1, 1, 1] },
});

const testPosedObbBounds = (): void => {
  const restWorld = new Map<string, PosedTransform>([
    ['bone', worldPoseFromTrs([0, 0, 0], IDENTITY, [1, 1, 1])],
  ]);

  // 1. Rotate 90deg about Z + translate: derived bounds and contact queries follow pose.
  const rotWorld = new Map<string, PosedTransform>([
    ['bone', worldPoseFromTrs([10, 0, 0], QUARTER_TURN_Z, [1, 1, 1])],
  ]);
  const posed = transformObb(box('arm', 'bone', [0, 0, 0], [4, 1, 1]), restWorld, rotWorld);
  const expected = box('arm', 'bone', [9, 0, 0], [10, 4, 1]);
  assertVecClose(posed.center, [9.5, 2, 0.5], 'center');
  assertVecClose(posed.aabbMin, expected.aabbMin, 'aabbMin');
  assertVecClose(posed.aabbMax, expected.aabbMax, 'aabbMax');
  assert.deepEqual(sortedCorners(posed), sortedCorners(expected));
  assert.ok(Math.abs(posed.volume - 4) < EPS, `volume ${posed.volume}`);
  assert.equal(obbsTouchWithin(posed, box('hand', null, [9, 4, 0], [10, 5, 1]), 0.05), true);
  assert.equal(obbsTouchWithin(posed, box('rest', null, [4, 0, 0], [5, 1, 1]), 0.05), false);

  // 2. Posed scale change rescales volume as 8 * product(half).
  const scaledWorld = new Map<string, PosedTransform>([
    ['bone', worldPoseFromTrs([0, 0, 0], IDENTITY, [2, 1, 1])],
  ]);
  const scaled = transformObb(box('arm', 'bone', [0, 0, 0], [4, 1, 1]), restWorld, scaledWorld);
  assertVecClose(scaled.aabbMin, [0, 0, 0], 'scaled aabbMin');
  assertVecClose(scaled.aabbMax, [8, 1, 1], 'scaled aabbMax');
  assert.ok(Math.abs(scaled.volume - 8) < EPS, `scaled volume ${scaled.volume}`);

  // 3. Sheared affine boxes use exact volume and true face normals in SAT penetration/touch.
  const rest = new Map<string, PosedTransform>([
    ['childA', worldPoseFromTrs([0, 0, 0], IDENTITY, [1, 1, 1])],
    ['childB', worldPoseFromTrs([0, 0, 0], IDENTITY, [1, 1, 1])],
  ]);
  const rot45Z = quatFromEulerXyzDeg([0, 0, 45]);
  const shearedPosed = new Map<string, PosedTransform>([
    [
      'childA',
      composeWorldPose(
        worldPoseFromTrs([0, 0, 0], IDENTITY, [3, 1, 1]),
        [0, 0, 0],
        rot45Z,
        [1, 1, 1],
      ),
    ],
    [
      'childB',
      composeWorldPose(
        worldPoseFromTrs([7, 0, 0], IDENTITY, [3, 1, 1]),
        [0, 0, 0],
        rot45Z,
        [1, 1, 1],
      ),
    ],
  ]);
  const boxA = transformObb(box('door', 'childA', [-1, -1, -1], [1, 1, 1]), rest, shearedPosed);
  const boxB = transformObb(box('cab', 'childB', [-1, -1, -1], [1, 1, 1]), rest, shearedPosed);
  assert.ok(Math.abs(boxA.volume - 24) < 1e-6, `sheared volume ${boxA.volume} != 24`);

  const sqrt10 = Math.sqrt(10);
  const expectedDepth = (6 * Math.SQRT2 - 7) / sqrt10;
  const depth = obbPenetrationDepth(boxA, boxB);
  assert.ok(Math.abs(depth - expectedDepth) < 1e-6, `sheared penetration ${depth}`);
  assert.equal(obbsTouchWithin(boxA, boxB, 0), true);

  const separatedBox = (faceGap: number, zShift = 0) => {
    const shift = 2 * (3 / Math.sqrt(5)) + faceGap;
    const parentSep = worldPoseFromTrs(
      [shift / sqrt10, (shift * 3) / sqrt10, zShift],
      IDENTITY,
      [3, 1, 1],
    );
    const posedSep = new Map<string, PosedTransform>([
      ['childB', composeWorldPose(parentSep, [0, 0, 0], rot45Z, [1, 1, 1])],
    ]);
    return transformObb(box('cab_sep', 'childB', [-1, -1, -1], [1, 1, 1]), rest, posedSep);
  };
  const seamMargin = 0.4;
  for (const gap of [0.1, 0.3, 0.5]) {
    const boxSep = separatedBox(gap);
    if (gap === 0.1) {
      assert.ok(boxA.aabbMax[0] > boxSep.aabbMin[0] && boxA.aabbMax[1] > boxSep.aabbMin[1]);
    }
    assert.ok(
      boxA.aabbMax[0] + seamMargin > boxSep.aabbMin[0] &&
        boxA.aabbMax[1] + seamMargin > boxSep.aabbMin[1],
    );
    assert.equal(obbPenetrationDepth(boxA, boxSep), 0);
    assert.equal(obbsTouchWithin(boxA, boxSep, 0), false);
    assert.equal(obbsTouchWithin(boxA, boxSep, seamMargin), gap < seamMargin, `face gap ${gap}`);
    assert.equal(obbsTouchWithin(boxSep, boxA, seamMargin), gap < seamMargin, `rev gap ${gap}`);
  }
  for (const gap of [0.2, 0.3]) {
    const diagonal = separatedBox(gap, 2 + gap);
    assert.equal(
      obbsTouchWithin(boxA, diagonal, seamMargin),
      Math.SQRT2 * gap < seamMargin,
      `diagonal gap ${Math.SQRT2 * gap}`,
    );
  }
};

const testQuaternionSampling = (): void => {
  const restEuler: Vec3 = [15, -20, 10];
  const nodes: Record<string, SceneNode> = { arm: makeBone('arm', restEuler) };
  const qA = quatFromEulerXyzDeg([0, 0, 0]);
  const qB = quatFromEulerXyzDeg([0, 90, 0]);
  const qC = quatFromEulerXyzDeg([90, 90, 0]);
  const restQ = quatFromEulerXyzDeg(restEuler);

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
  const smoothMap = buildChannelLookup({
    id: 'smooth_clip' as ClipId,
    name: 'smooth_clip',
    durationSeconds: 1,
    fps: 24,
    loop: 'once',
    channels: { arm_smooth: smoothCh },
    triggers: {},
  });
  for (const t of [0.25, 0.5, 0.75]) {
    assertQuatClose(
      poseBonesAt(nodes, smoothMap, t).get('arm')!.quat,
      sampleComposedQuaternionChannel(smoothCh, t, restEuler)!,
      `smooth@${t}`,
    );
  }
  assert.ok(
    quatAngleDeg(
      poseBonesAt(nodes, smoothMap, 0.25).get('arm')!.quat,
      mulQuat(restQ, slerpQuat(qA, qB, 0.5)),
    ) > 1,
    'smooth catmullrom quaternion sampling uses Hermite, not forced linear SLERP',
  );

  // Mixed partial quaternion + Euler-backed key converts Euler instead of substituting identity.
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
  const mixedMap = buildChannelLookup({
    id: 'mixed_clip' as ClipId,
    name: 'mixed_clip',
    durationSeconds: 1,
    fps: 24,
    loop: 'once',
    channels: { arm_mixed: mixedCh },
    triggers: {},
  });
  for (const t of [0.25, 0.5, 0.75]) {
    assertQuatClose(
      poseBonesAt(nodes, mixedMap, t).get('arm')!.quat,
      sampleComposedQuaternionChannel(mixedCh, t, restEuler)!,
      `mixed@${t}`,
    );
  }
  assert.ok(
    quatAngleDeg(poseBonesAt(nodes, mixedMap, 0.5).get('arm')!.quat, restQ) > 80,
    'missing quaternion on mixed key converts Euler rather than collapsing to identity',
  );

  // Real audit consumer prepares unfrozen source channels once across all clip timestamps.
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
        keys: rawKeys.map(
          (k, i) =>
            new Proxy(k, {
              get(target, prop, receiver) {
                if (prop === 'quaternion') reads[i]! += 1;
                return Reflect.get(target, prop, receiver);
              },
            }),
        ),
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
  assert.equal(
    checkWeaponForwardInStanceClips(model, [
      { bone: weaponBone, fromPort: 'hand_r', toPort: 'grip' },
    ]),
    null,
  );
  assert.deepEqual(reads, [1, 1, 1], 'prepares each unfrozen quaternion key once');
};

const readGltfStep = (glbBytes: Uint8Array, path: 'rotation' | 'translation', time: number) => {
  const glb = parseGlbContainer<GltfDocument>(glbBytes);
  assert.ok(glb && glb.binChunk);
  const animation = glb.gltf.animations![0]!;
  const channel = animation.channels.find((ch) => ch.target.path === path);
  assert.ok(channel, `missing GLB ${path} channel`);
  const sampler = animation.samplers[channel.sampler]!;
  assert.equal(sampler.interpolation, 'STEP', path);
  const view = new DataView(glb.binChunk.buffer, glb.binChunk.byteOffset, glb.binChunk.byteLength);
  const readAccessor = (accIdx: number): number[] => {
    const acc = glb.gltf.accessors![accIdx]!;
    const bv = glb.gltf.bufferViews![acc.bufferView]!;
    const start = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
    const comps = acc.type === 'VEC4' ? 4 : acc.type === 'VEC3' ? 3 : 1;
    const out: number[] = [];
    for (let i = 0; i < acc.count * comps; i += 1) {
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
    if (times[i]! <= time) idx = i;
  }
  const comps = path === 'rotation' ? 4 : 3;
  assert.equal(vals.length, times.length * comps);
  return vals.slice(idx * comps, (idx + 1) * comps);
};

const testStepAndGlbSampling = (): Promise<void> => {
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
  const chMap = buildChannelLookup({
    id: 'step_clip' as ClipId,
    name: 'step_clip',
    durationSeconds: 1,
    fps: 20,
    loop: 'once',
    channels: { root_rot: rotCh, root_pos: posCh },
    triggers: {},
  });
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
  const glbSrc = `ashfox 1
model wolf {
  resource Rig : rig_contract {
    handedness = right;
    joint root { parent = none; role = root; channels = (position, rotation); }
  }
  skeleton Skel : Rig { bind root { parent_origin = (0u, 0u, 0u); } }
  resource Skin : surface_contract { chart body { layout = box; coverage = opaque; } material = opaque; }
  surface skin : Skin {
    material = opaque;
    texture atlas {
      atlas = (16px, 16px); density = 1; background = m; background_alpha = 255;
      palette { m = (#606870, #808890, #a0a8b0); }
      chart body { layout = box; fill = m; grain = none; }
    }
  }
  component Body {
    requires rig r : Rig; requires surface s : Skin;
    bind bone root to r.root;
    geometry { bone root { cube c { at = (-1u, 0u, -1u); size = (2u, 2u, 2u); surface = s.body; } } }
  }
  motion step_clip : Rig {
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
  const nativeClip = Object.values(glbProject.document.animations)[0]!;
  const targetNodeId = Object.values(nativeClip.channels)[0]!.targetNodeId;
  const glbClip = {
    ...nativeClip,
    channels: { ...nativeClip.channels, [posCh.id]: { ...posCh, targetNodeId } },
  };
  const document = { ...glbProject.document, animations: { [glbClip.id]: glbClip } };
  const glbTextures = new Map(
    Object.values(glbProject.document.textures).map((t) => [
      t.source.key,
      { bytes: canonicalTextureBytes(glbProject.document, t), contentType: t.source.contentType },
    ]),
  );
  const boundarySamples = [
    [0.5 - 1e-4, q0, [0, 0, 0]],
    [0.5 - 2 ** -21, q0, [0, 0, 0]],
    [0.5 - 2 ** -23, q0, [0, 0, 0]],
    [0.5, q1, [4, 0, 0]],
    [0.5 + 2 ** -21, q1, [4, 0, 0]],
    [0.5 + 1e-4, q1, [4, 0, 0]],
  ] as const;

  const channels = [bakedRot, bakedPos];
  const preparedBaked = prepareBakedChannels(channels);
  const sampleWorld = prepareBakedWorldSampler([rigJoint], channels, preparedBaked);
  for (const [t, expectedQ, expectedPos] of boundarySamples) {
    const canonicalQ = sampleComposedQuaternionChannel(rotCh, t, [0, 0, 0])!;
    const canonicalPos = sampleComposedNumericTransformChannel(posCh, t, { restValue: [0, 0, 0] })!;
    const obbPose = poseBonesAt(nodes, chMap, t).get('root')!;
    const bakedWorld = sampleWorld(t).get('root')!;
    assertQuatClose(canonicalQ, expectedQ, `canonical@${t}`);
    assertQuatClose(obbPose.quat, canonicalQ, `poseObb@${t}`);
    assertQuatClose(bakedWorld.quat, canonicalQ, `motionDeathGate@${t}`);
    assertQuatClose(preparedBaked.sampleQuat(bakedRot, t), canonicalQ, `bakedQuat@${t}`);
    assertVecClose(canonicalPos, expectedPos, `canonicalPos@${t}`);
    assertVecClose(obbPose.pos, canonicalPos, `poseObbPos@${t}`);
    assertVecClose(bakedWorld.pos, canonicalPos, `motionDeathGatePos@${t}`);
    assertVecClose(preparedBaked.sampleVec3(bakedPos, t, [0, 0, 0]), canonicalPos, `bakedPos@${t}`);
  }

  // Sub-microsecond LINEAR segment with float32-representable endpoints and quarters.
  const shortDuration = 2 ** -21;
  const shortPos: TransformChannel = {
    ...posCh,
    keys: [
      { ...posCh.keys[0]!, timeSeconds: 0.25, interpolation: 'linear' },
      { ...posCh.keys[1]!, timeSeconds: 0.25 + shortDuration, interpolation: 'linear' },
    ],
  };
  const shortBaked: BakedChannel = {
    ...bakedPos,
    keys: [
      { ...bakedPos.keys[0]!, time: 0.25, interpolation: 'linear' },
      { ...bakedPos.keys[1]!, time: 0.25 + shortDuration, interpolation: 'linear' },
    ],
  };
  const preparedShortBaked = prepareBakedChannels([shortBaked]);
  for (const fraction of [0, 0.25, 0.5, 0.75, 1]) {
    const t = 0.25 + fraction * shortDuration;
    const expected = [4 * fraction, 0, 0];
    assertVecClose(
      sampleComposedNumericTransformChannel(shortPos, t, { restValue: [0, 0, 0] })!,
      expected,
      `short linear@${t}`,
    );
    assertVecClose(
      preparedShortBaked.sampleVec3(shortBaked, t, [0, 0, 0]),
      expected,
      `short baked@${t}`,
    );
  }

  // First loop velocity probe is exactly on a STEP key; last is stationary.
  const bakedClip: BakedClip = {
    id: 'step_clip',
    name: 'step_clip',
    duration: 5 / 16,
    fps: 64,
    loop: 'loop',
    channels: [
      {
        ...bakedRot,
        keys: [
          { time: 0, value: q0, interpolation: 'step' },
          { time: 1 / 64, value: q1, interpolation: 'step' },
          { time: 1 / 8, value: q0, interpolation: 'step' },
          { time: 5 / 16, value: q0, interpolation: 'step' },
        ],
      },
    ],
    cues: [],
    sampledFrames: 4,
  };
  const loopMetric = evaluateMotionQuality({ clips: [bakedClip], joints: [rigJoint] }).metrics.find(
    (m) => m.id === 'motion.loopContinuity',
  );
  assert.equal(loopMetric?.value, 90 * 64, 'STEP at the first loop velocity probe');

  return exportGltfResolved(
    document,
    readExportAdapterInput({ target: 'glb', modelPath: 'step_glb' }),
    glbProject.build,
    { resolveBlob: async (blob) => glbTextures.get(blob.key) ?? null },
  ).then((bundle) => {
    const glbFile = bundle.files.find((f) => f.kind === 'binary' && f.path.endsWith('.glb'));
    assert.ok(glbFile?.kind === 'binary');
    for (const [t, expectedQ, expectedPos] of boundarySamples) {
      const [x, y, z, w] = readGltfStep(glbFile.data, 'rotation', t);
      assertQuatClose([x!, y!, z!, w!], expectedQ, `glb@${t}`, 1e-2);
      assertVecClose(
        readGltfStep(glbFile.data, 'translation', t),
        expectedPos.map((v) => v / 16),
        `glbPos@${t}`,
      );
    }
  });
};

testPosedObbBounds();
testQuaternionSampling();
registerTest(testStepAndGlbSampling());
console.log('posed OBB bounds, quaternion and STEP sampling ok');

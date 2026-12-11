import assert from 'node:assert/strict';
import type { BakedChannel, BakedClip, RigJoint } from '../../src/animation/contract';
import {
  prepareBakedChannels,
  sampleComposedNumericTransformChannel,
  sampleComposedQuaternionChannel,
} from '../../src/animation/numericChannel';
import { quatFromEulerXyzDeg } from '../../src/animation/quat';
import type { WorldPose } from '../../src/animation/worldPose';
import { evaluateMotionQuality } from '../../src/audit/model/motion';
import { resolveBakedJointWorld } from '../../src/audit/model/motionDeathGate';
import { buildChannelLookup, poseBonesAt } from '../../src/audit/model/poseObb';
import { parseGlbContainer, readExportAdapterInput } from '../../src';
import { adaptProjectForExport } from '../../src/export/adapter';
import type { GltfDocument } from '../../src/export/targets/gltf/contract';
import { exportGltfResolved } from '../../src/export/targets/gltf/exporter';
import { canonicalTextureBytes } from '../../src/export/texture';
import type { ChannelId, ClipId, EntityId, KeyframeId } from '../../src/model/identity';
import type { AnimationClip, TransformChannel } from '../../src/model/motion';
import type { SceneNode } from '../../src/model/scene';
import { exportProject } from '../export/fixture';
import { IDENTITY, assertQuatClose, assertVecClose, makeBone } from './poseobbfixture';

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
    if (times[i]! <= time) idx = i;
  }
  const comps = path === 'rotation' ? 4 : 3;
  assert.equal(vals.length, times.length * comps);
  return vals.slice(idx * comps, (idx + 1) * comps);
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
      {
        id: 'p0' as KeyframeId,
        timeSeconds: 0,
        value: [0, 0, 0],
        interpolation: 'step',
      },
      {
        id: 'p1' as KeyframeId,
        timeSeconds: 0.5,
        value: [4, 0, 0],
        interpolation: 'step',
      },
      {
        id: 'p2' as KeyframeId,
        timeSeconds: 1,
        value: [8, 0, 0],
        interpolation: 'step',
      },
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
    joint root { parent = none; role = root; channels = (position, rotation); }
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
  // Position source tracks undergo motion baking; test the lowered STEP channel at the export boundary.
  const nativeClip = Object.values(glbProject.document.animations)[0]!;
  const targetNodeId = Object.values(nativeClip.channels)[0]!.targetNodeId;
  const glbClip = {
    ...nativeClip,
    channels: {
      ...nativeClip.channels,
      [posCh.id]: { ...posCh, targetNodeId },
    },
  };
  const document = {
    ...glbProject.document,
    animations: { [glbClip.id]: glbClip },
  };
  const glbTextures = new Map(
    Object.values(glbProject.document.textures).map((t) => [
      t.source.key,
      {
        bytes: canonicalTextureBytes(glbProject.document, t),
        contentType: t.source.contentType,
      },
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
  const pendingGlb = exportGltfResolved(
    adaptProjectForExport(
      document,
      readExportAdapterInput({ target: 'glb', modelPath: 'step_glb' }),
    ),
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

  const preparedBaked = prepareBakedChannels([bakedRot, bakedPos]);
  for (const [t, expectedQ, expectedPos] of boundarySamples) {
    const canonicalQ = sampleComposedQuaternionChannel(rotCh, t, [0, 0, 0])!;
    const canonicalPos = sampleComposedNumericTransformChannel(posCh, t, {
      restValue: [0, 0, 0],
    })!;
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
    assertQuatClose(preparedBaked.sampleQuat(bakedRot, t), canonicalQ, `bakedQuat@${t}`);

    assertVecClose(canonicalPos, expectedPos, `canonicalPos@${t}`);
    assertVecClose(obbPose.pos, canonicalPos, `poseObbPos@${t}`);
    assertVecClose(bakedWorld.pos, canonicalPos, `motionDeathGatePos@${t}`);
    assertVecClose(preparedBaked.sampleVec3(bakedPos, t, [0, 0, 0]), canonicalPos, `bakedPos@${t}`);
  }

  // A sub-microsecond LINEAR segment with endpoints and quarters representable in float32.
  const shortDuration = 2 ** -21;
  const shortPos: TransformChannel = {
    ...posCh,
    keys: [
      { ...posCh.keys[0]!, timeSeconds: 0.25, interpolation: 'linear' },
      {
        ...posCh.keys[1]!,
        timeSeconds: 0.25 + shortDuration,
        interpolation: 'linear',
      },
    ],
  };
  const shortBaked: BakedChannel = {
    ...bakedPos,
    keys: [
      { ...bakedPos.keys[0]!, time: 0.25, interpolation: 'linear' },
      {
        ...bakedPos.keys[1]!,
        time: 0.25 + shortDuration,
        interpolation: 'linear',
      },
    ],
  };
  const preparedShortBaked = prepareBakedChannels([shortBaked]);
  for (const fraction of [0, 0.25, 0.5, 0.75, 1]) {
    const t = 0.25 + fraction * shortDuration;
    const expected = [4 * fraction, 0, 0];
    assertVecClose(
      sampleComposedNumericTransformChannel(shortPos, t, {
        restValue: [0, 0, 0],
      })!,
      expected,
      `short linear@${t}`,
    );
    assertVecClose(
      preparedShortBaked.sampleVec3(shortBaked, t, [0, 0, 0]),
      expected,
      `short baked@${t}`,
    );
  }

  // The first loop velocity probe is exactly on a STEP key; the last is stationary.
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
  const motionReport = evaluateMotionQuality({
    clips: [bakedClip],
    joints: [rigJoint],
  });
  const loopMetric = motionReport.metrics.find((m) => m.id === 'motion.loopContinuity');
  assert.equal(loopMetric?.value, 90 * 64, 'STEP at the first loop velocity probe');
  const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
    .__ashfoxEngineTestPromises;
  if (Array.isArray(bucket)) bucket.push(pendingGlb);
}

console.log('posed OBB sampling ok');

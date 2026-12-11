import assert from 'node:assert/strict';
import {
  bakeClip,
  compileProjectBundleResolved,
  parseGlbContainer,
  readExportAdapterInput,
} from '../../src';
import type {
  BakedChannel,
  ClipSpec,
  CurveSpec,
  Quat,
  RigJoint,
} from '../../src/animation/contract';
import {
  prepareBakedQuatChannel,
  prepareComposedNumericTransformChannel,
  prepareComposedQuaternionChannel,
  sampleBakedQuatChannel,
  sampleBakedVec3Channel,
  sampleComposedNumericTransformChannel,
  sampleNumericTransformChannel,
} from '../../src/animation/numericChannel';
import { IDENTITY_QUAT, quatAngleDeg, quatFromEulerXyzDeg } from '../../src/animation/quat';
import { evaluateMotionQuality } from '../../src/audit/model/motion';
import { canonicalTextureBytes } from '../../src/export/texture';
import type { TransformChannel, Vec3 } from '../../src/model';
import { exportProject } from '../export/fixture';

const SMOOTH: CurveSpec = { kind: 'smooth' };

const joint = (id: string, parentId: string | null): RigJoint => ({
  id,
  parentId,
  role: id === 'pelvis' ? 'root' : 'prop',
  channels: ['position', 'rotation', 'scale'],
  restPosition: [0, 0, 0],
  restRotation: IDENTITY_QUAT,
  restScale: [1, 1, 1],
});

const assertVecClose = (actual: Vec3, expected: Vec3, label: string, eps = 1e-5): void => {
  for (let i = 0; i < 3; i += 1) {
    assert.ok(Math.abs(actual[i]! - expected[i]!) <= eps, `${label}[${i}]: ${actual[i]}`);
  }
};

// 1. Frozen WeakMap caching, duplicate-time binary search, and mutable safety for Vec3 channels.
const verifyNumericVec3 = (): void => {
  let frozenReads = 0;
  const frozenKey = (id: string, timeSeconds: number, value: Vec3) =>
    new Proxy(
      Object.freeze({
        id,
        timeSeconds,
        interpolation: 'catmullrom' as const,
        value: Object.freeze([...value] as const),
      }),
      {
        get(target, prop, receiver) {
          if (prop === 'value') frozenReads += 1;
          return Reflect.get(target, prop, receiver);
        },
      },
    );
  const frozenPos: TransformChannel = {
    id: 'pos',
    targetNodeId: 'pelvis',
    property: 'position',
    keys: Object.freeze([
      frozenKey('k2', 1, [4, 0, 0]),
      frozenKey('k0', 0, [0, 0, 0]),
      frozenKey('k1', 0.5, [2, 4, 0]),
    ]),
  };
  assertVecClose(sampleNumericTransformChannel(frozenPos, 0.5)!, [2, 4, 0], 'frozen peak');
  const afterFirst = frozenReads;
  assert.ok(afterFirst > 0);
  for (let i = 0; i <= 30; i += 1) {
    const t = i / 30;
    const raw = sampleNumericTransformChannel(frozenPos, t)!;
    const comp = sampleComposedNumericTransformChannel(frozenPos, t, {
      restValue: [1, 2, 3],
      translationScale: 0.5,
    })!;
    assertVecClose(comp, [1 + raw[0] * 0.5, 2 + raw[1] * 0.5, 3 + raw[2] * 0.5], `comp@${t}`);
  }
  assert.equal(frozenReads, afterFirst, 'frozen vec3 channel must cache prepared keys');
  assert.equal(sampleNumericTransformChannel(frozenPos, Number.NaN), null);
  assert.equal(
    sampleComposedNumericTransformChannel(frozenPos, 0.5, { restValue: [Number.NaN, 0, 0] }),
    null,
  );

  // Duplicate timestamp boundary: [0, 0.5, 0.5, 1.0] selects upper segment at t=0.5.
  const dup = prepareComposedNumericTransformChannel(
    {
      id: 'dup',
      targetNodeId: 'pelvis',
      property: 'position',
      keys: [
        { id: 'a', timeSeconds: 0, value: [0, 0, 0], interpolation: 'linear' },
        { id: 'b', timeSeconds: 0.5, value: [10, 0, 0], interpolation: 'linear' },
        { id: 'c', timeSeconds: 0.5, value: [20, 0, 0], interpolation: 'linear' },
        { id: 'd', timeSeconds: 1, value: [30, 0, 0], interpolation: 'linear' },
      ],
    },
    { restValue: [0, 0, 0] },
  )!;
  assertVecClose(dup(0.25)!, [5, 0, 0], 'dup@0.25');
  assertVecClose(dup(0.5)!, [20, 0, 0], 'dup@0.5');
  assertVecClose(dup(0.75)!, [25, 0, 0], 'dup@0.75');

  const mutVal: [number, number, number] = [0, 6, 0];
  const mutPos: TransformChannel = {
    id: 'mut',
    targetNodeId: 'pelvis',
    property: 'position',
    keys: Object.freeze([
      Object.freeze({
        id: 'a',
        timeSeconds: 0,
        value: Object.freeze([0, 0, 0] as const),
        interpolation: 'linear' as const,
      }),
      Object.freeze({ id: 'b', timeSeconds: 1, value: mutVal, interpolation: 'linear' as const }),
    ]),
  };
  assertVecClose(sampleNumericTransformChannel(mutPos, 0.5)!, [0, 3, 0], 'mutable before');
  mutVal[1] = 12;
  assertVecClose(sampleNumericTransformChannel(mutPos, 0.5)!, [0, 6, 0], 'mutable after');
};

// 2. Frozen baked Vec3 cache + explicit prepared baked & composed quaternion samplers.
const verifyBakedAndQuatPrep = (): void => {
  let bakedVecReads = 0;
  const frozenBakedVec: BakedChannel = {
    jointId: 'pelvis',
    property: 'position',
    keys: Object.freeze(
      [
        { time: 1, value: [2, 0, 0] as const },
        { time: 0, value: [0, 0, 0] as const },
      ].map(
        (k) =>
          new Proxy(
            Object.freeze({
              time: k.time,
              interpolation: 'linear' as const,
              value: Object.freeze([...k.value] as const),
            }),
            {
              get(target, prop, receiver) {
                if (prop === 'value') bakedVecReads += 1;
                return Reflect.get(target, prop, receiver);
              },
            },
          ),
      ),
    ),
  };
  assertVecClose(sampleBakedVec3Channel(frozenBakedVec, 0.5, [0, 0, 0]), [1, 0, 0], 'baked vec3');
  const firstBaked = bakedVecReads;
  for (let i = 0; i < 25; i += 1) sampleBakedVec3Channel(frozenBakedVec, i / 25, [0, 0, 0]);
  assert.equal(bakedVecReads, firstBaked, 'frozen baked vec3 channel must cache');

  let bakedQuatReads = 0;
  const sampleBakedQ = prepareBakedQuatChannel(
    {
      jointId: 'arm',
      property: 'rotation',
      keys: [0, 0.5, 1].map((time) => ({
        time,
        interpolation: 'linear' as const,
        get value(): Quat {
          bakedQuatReads += 1;
          return quatFromEulerXyzDeg([time * 60, 0, 0]);
        },
      })),
    },
    IDENTITY_QUAT,
  );
  assert.equal(bakedQuatReads, 3);
  for (let i = 0; i <= 30; i += 1) assert.ok(sampleBakedQ(i / 30).every(Number.isFinite));
  assert.equal(bakedQuatReads, 3, 'prepared baked quat must not re-read source keys');
  assert.deepEqual(sampleBakedQ(Number.NaN), IDENTITY_QUAT);
  assert.equal(sampleBakedQuatChannel(undefined, 0.5, IDENTITY_QUAT), IDENTITY_QUAT);

  let rotReads = 0;
  const preparedRot = prepareComposedQuaternionChannel(
    {
      id: 'rot',
      targetNodeId: 'arm',
      property: 'rotation',
      keys: [0, 0.5, 1].map((timeSeconds, i) => ({
        id: `r${i}`,
        timeSeconds,
        interpolation: 'catmullrom' as const,
        get value(): Vec3 {
          rotReads += 1;
          return [timeSeconds * 45, 0, 0];
        },
      })),
    },
    [15, 0, 0],
  )!;
  assert.equal(rotReads, 3);
  assert.ok(quatAngleDeg(preparedRot(0)!, quatFromEulerXyzDeg([15, 0, 0])) < 1e-4);
  assert.ok(quatAngleDeg(preparedRot(1)!, quatFromEulerXyzDeg([60, 0, 0])) < 1e-4);
  assert.equal(rotReads, 3, 'prepared composed quat must not re-read source keys');
};

const BIRD_SOURCE = `ashfox 1
model wolf {
  rig contract Rig {
    handedness = right;
    joint pelvis { parent = none; role = root; channels = (position, rotation, scale); }
    joint wing_l { parent = pelvis; role = arm; channels = rotation; mirror = wing_r; }
    joint wing_r { parent = pelvis; role = arm; channels = rotation; mirror = wing_l; }
  }
  skeleton Skel implements Rig {
    bind pelvis { parent_origin = (0u, 8u, 0u); }
    bind wing_l { parent_origin = (3u, 1u, 0u); }
    bind wing_r { parent_origin = (-3u, 1u, 0u); }
  }
  surface contract Skin { chart body box { coverage = opaque; } material = opaque; }
  surface skin : Skin {
    material = opaque;
    texture atlas {
      atlas = (32px, 32px); density = 1; background = plum; background_alpha = 255;
      palette { plum = (#4c5a70, #687a96, #8ba0c0); }
      chart body box { fill = plum; grain = none; }
    }
  }
  component Body {
    requires rig r : Rig; requires surface s : Skin;
    bind bone pelvis to r.pelvis; bind bone wing_l to r.wing_l; bind bone wing_r to r.wing_r;
    geometry {
      bone pelvis {
        cube torso { origin = (-1u, 6u, -1u); size = (2u, 2u, 2u); surface = s.body; }
        bone wing_l { cube wl { origin = (2u, 8u, -1u); size = (2u, 2u, 2u); surface = s.body; } }
        bone wing_r { cube wr { origin = (-4u, 8u, -1u); size = (2u, 2u, 2u); surface = s.body; } }
      }
    }
  }
  motion fly for Rig {
    duration = 1.0s; fps = 24; loop = loop; rest_relative = true;
    track pelvis.position { key 0.0s = (0u, 0u, 0u) smooth; key 0.5s = (0u, 1u, 0u) smooth; key 1.0s = (0u, 0u, 0u) smooth; }
    track pelvis.scale { key 0.0s = (1, 1, 1) smooth; key 0.5s = (1.1, 0.9, 1.1) smooth; key 1.0s = (1, 1, 1) smooth; }
    track wing_l.rotation { key 0.0s = (0deg, 0deg, 30deg) smooth; key 0.5s = (0deg, 0deg, -35deg) smooth; key 1.0s = (0deg, 0deg, 30deg) smooth; }
    track wing_r.rotation { key 0.0s = (0deg, 0deg, -30deg) smooth; key 0.5s = (0deg, 0deg, 35deg) smooth; key 1.0s = (0deg, 0deg, -30deg) smooth; }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = Skel;
  motions = [fly];
  use Body { r = Rig; s = skin; }
}`;

// 3. GLB export prepares unfrozen channel keys once and produces byte-deterministic parity.
const verifyGltfAndParity = async (): Promise<void> => {
  const exportGlb = async () => {
    const project = exportProject(BIRD_SOURCE, 'bird-prep');
    const textures = new Map(
      Object.values(project.document.textures).map((t) => [
        t.source.key,
        { bytes: canonicalTextureBytes(project.document, t), contentType: t.source.contentType },
      ]),
    );
    const bundle = await compileProjectBundleResolved(
      project,
      readExportAdapterInput({ target: 'glb', modelPath: 'wolf' }),
      { resolveBlob: async (blob) => textures.get(blob.key) ?? null },
    );
    const glb = bundle.files.find((f) => f.kind === 'binary' && f.path.endsWith('.glb'));
    assert.ok(glb?.kind === 'binary');
    return { project, bytes: glb.data };
  };
  const [first, second] = [await exportGlb(), await exportGlb()];
  assert.equal(Buffer.compare(first.bytes, second.bytes), 0, 'GLB export must be byte-identical');
  const parsed = parseGlbContainer<{ animations: { name: string; channels: unknown[] }[] }>(
    first.bytes,
  );
  assert.ok(parsed && parsed.gltf.animations.length === 1);
  assert.ok(parsed.gltf.animations[0]!.channels.length >= 4, 'position, scale, and wing rotations');
};

const verifyBakeAuditParity = (): void => {
  const spec: ClipSpec = {
    id: 'bird_sec',
    name: 'bird_sec',
    duration: 1,
    fps: 24,
    loop: 'loop',
    rig: { joints: [joint('pelvis', null), joint('wing_l', 'pelvis'), joint('tail', 'pelvis')] },
    layers: [
      {
        id: 'base',
        mode: 'base',
        tracks: [
          {
            jointId: 'pelvis',
            property: 'position',
            keys: [
              { time: 0, value: [0, 0, 0], curve: SMOOTH },
              { time: 0.5, value: [0, 1, 0], curve: SMOOTH },
              { time: 1, value: [0, 0, 0], curve: SMOOTH },
            ],
          },
          {
            jointId: 'wing_l',
            property: 'rotation',
            keys: [
              { time: 0, value: [0, 0, 30], curve: SMOOTH },
              { time: 0.5, value: [0, 0, -35], curve: SMOOTH },
              { time: 1, value: [0, 0, 30], curve: SMOOTH },
            ],
          },
        ],
        waves: [
          {
            jointId: 'wing_l',
            property: 'rotation',
            axis: 'z',
            spec: { kind: 'flap', period: 1, amp: 10, comLiftAmp: 0.25 },
          },
        ],
      },
    ],
    secondaries: [
      { id: 's_tail', targetKind: 'joint', targetId: 'tail', stiffness: 20, damping: 5 },
    ],
  };
  const [bakedA, bakedB] = [bakeClip(spec), bakeClip(spec)];
  assert.equal(JSON.stringify(bakedA), JSON.stringify(bakedB), 'baked clip byte-deterministic');
  const auditA = evaluateMotionQuality({ clips: [bakedA], joints: spec.rig.joints });
  const auditB = evaluateMotionQuality({ clips: [bakedB], joints: spec.rig.joints });
  assert.equal(JSON.stringify(auditA), JSON.stringify(auditB), 'motion audit byte-deterministic');
};

verifyNumericVec3();
verifyBakedAndQuatPrep();
verifyBakeAuditParity();
const pending = verifyGltfAndParity();
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);

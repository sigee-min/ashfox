import assert from 'node:assert/strict';

import {
  parseGlbContainer,
  readExportAdapterInput,
  sampleComposedNumericTransformChannel,
  sampleComposedQuaternionChannel,
} from '../../src';
import type { AnimationClip, TransformChannel } from '../../src';
import { bakeClip } from '../../src/animation/bake';
import {
  analyzeGltfClip,
  gltfMixedStepTransitions,
  analyzeGltfClipAdaptations,
} from '../../src/animation/capability/gltfExport';

import type { ClipSpec } from '../../src/animation/contract';
import { prepareBakedChannels } from '../../src/animation/numericChannel';
import { IDENTITY_QUAT, quatAngleDeg, quatFromEulerXyzDeg } from '../../src/animation/quat';
import { adaptProjectForExport } from '../../src/export/adapter';
import { ProjectExportError } from '../../src/export/contract';
import { compileMinecraftAnimationChannel } from '../../src/export/minecraft/channel';
import { compileProjectBundleResolved } from '../../src/export/pipeline/compile';
import { validateExportTarget } from '../../src/export/pipeline/validate';
import { optimizeGltfAnimationSamples } from '../../src/export/targets/gltf/animation/samples';
import { canonicalTextureBytes } from '../../src/export/texture';
import { exportProject } from '../export/fixture';

const POS_STEP_MOTION = `motion pos_step_only : Rig {
    duration = 1.0s; fps = 20; loop = once; rest_relative = true;
    track root.position {
      key 0.0s = (0u, 0u, 0u) step;
      key 0.37s = (3u, 0u, 0u) step;
      key 0.73s = (6u, 0u, 0u) step;
    }
  }`;

const SOURCE = `ashfox 1
model wolf {
  resource Rig : rig_contract {
    handedness = right;
    joint root { parent = none; role = root; channels = (position, rotation, scale); }
    joint arm { parent = root; role=upper_limb;limb=arm;side=none; channels = (position, rotation, scale); }
  }
  skeleton Skel : Rig {
    bind root { parent_origin = (0u, 0u, 0u); }
    bind arm { parent_origin = (0u, 4u, 0u); }
  }
  resource Skin : surface_contract { chart body { layout = box; coverage = opaque; } material = opaque; }
  surface skin : Skin {
    material = opaque;
    texture atlas {
      atlas = (32px, 32px); density = 1; background = metal; background_alpha = 255;
      palette { metal = (#505660, #707884, #909aa8); }
      chart body { layout = box; fill = metal; grain = none; }
    }
  }
  component Body {
    requires rig r : Rig; requires surface s : Skin;
    bind bone root to r.root; bind bone arm to r.arm;
    geometry {
      bone root {
        cube base { origin = (-1u, 0u, -1u); size = (2u, 2u, 2u); surface = s.body; }
        bone arm { cube limb { origin = (-1u, 4u, -1u); size = (2u, 2u, 2u); surface = s.body; } }
      }
    }
  }
  motion mixed_all : Rig {
    duration = 1.0s; fps = 20; loop = once; rest_relative = true;
    track root.position {
      key 0.0s = (0u, 0u, 0u) step;
      key 0.37s = (4u, 2u, 0u) linear;
      key 1.0s = (4u, 6u, 0u) linear;
    }
    track arm.rotation {
      key 0.0s = (0deg, 0deg, 0deg) step;
      key 0.37s = (60deg, 0deg, 0deg) linear;
      key 1.0s = (0deg, 0deg, 0deg) linear;
    }
    track arm.scale {
      key 0.0s = (1, 1, 1) step;
      key 0.37s = (1.5, 1, 1) linear;
      key 1.0s = (1, 1, 1) linear;
    }
  }
  ${POS_STEP_MOTION}
  motion fractional_step : Rig {
    duration = 1.0s; fps = 20; loop = once; rest_relative = true;
    track root.position {
      key 0.0s = (0u, 0u, 0u) step;
      key 0.2000004s = (4u, 0u, 0u) linear;
      key 1.0s = (6u, 0u, 0u) linear;
    }
  }
  motion big_mixed_rot : Rig {
    duration = 1.0s; fps = 20; loop = once; rest_relative = true;
    track arm.rotation {
      key 0.0s = (0deg, 0deg, 0deg) step;
      key 0.37s = (150deg, 0deg, 0deg) linear;
      key 1.0s = (180deg, 0deg, 0deg) linear;
    }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = Skel;
  motions = [mixed_all, pos_step_only, fractional_step, big_mixed_rot];
  use Body { r = Rig; s = skin; }
}
`;

const project = exportProject(SOURCE, 'step-bake');
const clips = new Map(Object.values(project.document.animations).map((c) => [c.name, c] as const));
const findChannel = (
  clipName: string,
  boneName: string,
  property: TransformChannel['property'],
): TransformChannel => {
  const clip = clips.get(clipName)!;
  const node = Object.values(project.document.scene.nodes).find((n) => n.name === boneName)!;
  const channel = Object.values(clip.channels).find(
    (c) => c.targetNodeId === node.id && c.property === property,
  );
  assert.ok(channel, `missing ${clipName} ${boneName}.${property}`);
  return channel;
};

// 1. Mixed STEP/linear position, rotation, and scale preserve exact off-grid 0.37s hold semantics.
{
  const pos = findChannel('mixed_all', 'root', 'position');
  assert.ok(pos.keys.some((k) => k.interpolation === 'step'));
  assert.ok(pos.keys.some((k) => k.interpolation === 'linear'));
  const before = sampleComposedNumericTransformChannel(pos, 0.369, { restValue: [0, 0, 0] })!;
  const at = sampleComposedNumericTransformChannel(pos, 0.37, { restValue: [0, 0, 0] })!;
  const after = sampleComposedNumericTransformChannel(pos, 0.685, { restValue: [0, 0, 0] })!;
  assert.ok(Math.hypot(before[0], before[1], before[2]) < 1e-5, 'position holds before 0.37s');
  assert.ok(Math.hypot(at[0] - 4, at[1] - 2, at[2]) < 1e-5, 'position jumps at 0.37s');
  assert.ok(Math.hypot(after[0] - 4, after[1] - 4, after[2]) < 1e-3, 'position ramps after 0.37s');

  const rot = findChannel('mixed_all', 'arm', 'rotation');
  const rotBefore = sampleComposedQuaternionChannel(rot, 0.369, [0, 0, 0])!;
  const rotAt = sampleComposedQuaternionChannel(rot, 0.37, [0, 0, 0])!;
  const rotAfter = sampleComposedQuaternionChannel(rot, 0.685, [0, 0, 0])!;
  assert.ok(quatAngleDeg(rotBefore, IDENTITY_QUAT) < 1e-4, 'rotation holds before 0.37s');
  assert.ok(quatAngleDeg(rotAt, quatFromEulerXyzDeg([60, 0, 0])) < 1e-4, 'rotation jumps at 0.37s');
  assert.ok(quatAngleDeg(rotAfter, quatFromEulerXyzDeg([30, 0, 0])) < 0.2, 'rotation ramps after');

  const scl = findChannel('mixed_all', 'arm', 'scale');
  const sclBefore = sampleComposedNumericTransformChannel(scl, 0.369, { restValue: [1, 1, 1] })!;
  const sclAt = sampleComposedNumericTransformChannel(scl, 0.37, { restValue: [1, 1, 1] })!;
  const sclAfter = sampleComposedNumericTransformChannel(scl, 0.685, { restValue: [1, 1, 1] })!;
  assert.ok(Math.abs(sclBefore[0] - 1) < 1e-5, 'scale holds 1 before 0.37s');
  assert.ok(Math.abs(sclAt[0] - 1.5) < 1e-5, 'scale jumps to 1.5 at 0.37s');
  assert.ok(Math.abs(sclAfter[0] - 1.25) < 1e-3, 'scale ramps to 1.25 at midpoint');

  // Minecraft Bedrock encodes held pre/post on position, rotation, and scale.
  const bedrockPos = compileMinecraftAnimationChannel(pos, {
    formatVersion: '1.8.0',
    dialect: 'bedrock',
  }) as Record<string, { pre?: readonly number[]; post?: readonly number[] }>;
  assert.deepEqual(bedrockPos['0.37']?.pre, [0, 0, 0]);
  assert.deepEqual(bedrockPos['0.37']?.post, [-4, 2, 0]);
  const geckoPos = compileMinecraftAnimationChannel(pos, {
    formatVersion: '1.8.0',
    dialect: 'geckolib5',
  }) as Record<string, { lerp_mode?: string }>;
  assert.equal(geckoPos['0']?.lerp_mode, 'step');
}

// 2. Pure STEP position track preserves all keys as STEP with off-grid timestamps.
{
  const posStep = findChannel('pos_step_only', 'root', 'position');
  assert.ok(
    posStep.keys.every((k) => k.interpolation === 'step'),
    'position STEP-only channel keeps all keys as step',
  );
  assert.deepEqual(
    posStep.keys.map((k) => k.timeSeconds),
    [0, 0.37, 0.73],
  );
  const before = sampleComposedNumericTransformChannel(posStep, 0.729, { restValue: [0, 0, 0] })!;
  const at = sampleComposedNumericTransformChannel(posStep, 0.73, { restValue: [0, 0, 0] })!;
  assert.ok(Math.abs(before[0] - 3) < 1e-5);
  assert.ok(Math.abs(at[0] - 6) < 1e-5);
}

// 3. Large-angle (>=120deg) mixed STEP->linear rotation jumps cleanly at 0.37s.
{
  const bigRot = findChannel('big_mixed_rot', 'arm', 'rotation');
  const before = sampleComposedQuaternionChannel(bigRot, 0.369, [0, 0, 0])!;
  const at = sampleComposedQuaternionChannel(bigRot, 0.37, [0, 0, 0])!;
  assert.ok(quatAngleDeg(before, IDENTITY_QUAT) < 1e-4, 'big STEP holds 0deg before 0.37s');
  assert.ok(
    quatAngleDeg(at, quatFromEulerXyzDeg([150, 0, 0])) < 1e-3,
    'big STEP jumps to 150deg at exact 0.37s',
  );
}

// Canonical lowering must preserve a declared boundary finer than the uniform bake grid.
{
  const pos = findChannel('fractional_step', 'root', 'position');
  assert.ok(pos.keys.some((k) => k.timeSeconds === 0.2000004));
  const sample = (t: number) =>
    sampleComposedNumericTransformChannel(pos, t, { restValue: [0, 0, 0] })!;
  assert.deepEqual(sample(0.20000039), [0, 0, 0]);
  assert.deepEqual(sample(0.2000004), [4, 0, 0]);
  assert.ok(Math.abs(sample(0.20000041)[0] - 4) < 1e-6);
}

// 4. Layered clip with poseKeys STEP + additive continuous wave preserves exact STEP discontinuity.
{
  const clipSpec: ClipSpec = {
    id: 'layered_step',
    name: 'layered_step',
    duration: 1.0,
    fps: 20,
    loop: 'once',
    rig: {
      joints: [
        {
          id: 'root',
          parentId: null,
          role: 'root',
          channels: ['position', 'rotation'],
          restPosition: [0, 0, 0],
          restRotation: IDENTITY_QUAT,
          restScale: [1, 1, 1],
        },
      ],
    },
    poses: [
      { id: 'p0', joints: { root: { position: [0, 0, 0], rotationDeg: [0, 0, 0] } } },
      { id: 'p1', joints: { root: { position: [0, 4, 0], rotationDeg: [0, 90, 0] } } },
    ],
    layers: [
      {
        id: 'base',
        mode: 'base',
        poseKeys: [
          { time: 0, poseId: 'p0', curve: { kind: 'step' } },
          { time: 0.37, poseId: 'p1', curve: { kind: 'linear' } },
        ],
      },
      {
        id: 'add_step',
        mode: 'additive',
        weight: 1,
        tracks: [
          {
            jointId: 'root',
            property: 'position',
            keys: [
              { time: 0, value: [0, 0, 0], curve: { kind: 'step' } },
              { time: 0.63, value: [2, 0, 0], curve: { kind: 'step' } },
            ],
          },
        ],
      },
    ],
  };
  const baked = bakeClip(clipSpec);
  const prepared = prepareBakedChannels(baked.channels);
  const pos = baked.channels.find((c) => c.jointId === 'root' && c.property === 'position')!;
  const rot = baked.channels.find((c) => c.jointId === 'root' && c.property === 'rotation')!;
  assert.deepEqual(prepared.sampleVec3(pos, 0.369, [0, 0, 0]), [0, 0, 0]);
  assert.deepEqual(prepared.sampleVec3(pos, 0.37, [0, 0, 0]), [0, 4, 0]);
  assert.deepEqual(prepared.sampleVec3(pos, 0.629, [0, 0, 0]), [0, 4, 0]);
  assert.deepEqual(prepared.sampleVec3(pos, 0.63, [0, 0, 0]), [2, 4, 0]);
  assert.ok(quatAngleDeg(prepared.sampleQuat(rot, 0.369), IDENTITY_QUAT) < 1e-4);
  assert.ok(quatAngleDeg(prepared.sampleQuat(rot, 0.37), quatFromEulerXyzDeg([0, 90, 0])) < 1e-4);
}

// 5. glTF bounded mixed-step approximation is diagnosed, and unrepresentable bounds fail closed.
{
  const mixedClip = clips.get('mixed_all')!;
  assert.deepEqual(analyzeGltfClip(mixedClip, 'gltf.2'), []);
  const adaptations = analyzeGltfClipAdaptations(mixedClip, 'gltf.2');
  const mixedAdaptations = adaptations.filter((a) => a.code === 'mixed_interpolation');
  assert.equal(mixedAdaptations.length, 3, 'all 3 mixed channels report glTF conversion');
  assert.ok(mixedAdaptations.every((a) => a.disposition === 'converted'));

  // Float32-unrepresentable transition bound is rejected explicitly.

  const posChannel = findChannel('mixed_all', 'root', 'position');
  const unrepresentableClip: AnimationClip = {
    ...mixedClip,
    durationSeconds: 10_001,
    channels: {
      [posChannel.id]: {
        ...posChannel,
        keys: [
          { id: 'k0', timeSeconds: 10_000, value: [0, 0, 0], interpolation: 'step' },
          { id: 'k1', timeSeconds: 10_000.0001, value: [4, 0, 0], interpolation: 'linear' },
        ],
      },
    },
  };
  assert.throws(
    () => gltfMixedStepTransitions(unrepresentableClip.channels[posChannel.id]!),
    /Float32 transition bound/,
  );
  const issues = analyzeGltfClip(unrepresentableClip, 'gltf.2');
  assert.equal(issues.length, 1);
  assert.equal(issues[0]!.code, 'mixed_interpolation');
  const adapted = adaptProjectForExport(
    { ...project.document, animations: { [unrepresentableClip.id]: unrepresentableClip } },
    { target: 'glb', modelPath: 'stepbox' },
  );
  assert.throws(
    () =>
      validateExportTarget(adapted, {
        profileId: 'gltf.2',
        errorMessage: 'glTF validation failed.',
      }),
    (err: unknown) => err instanceof ProjectExportError,
  );
}

// 6. Full GLB export succeeds: pos_step_only keeps native STEP sampler, mixed_all compiles cleanly.
const pending = (async () => {
  const textures = new Map(
    Object.values(project.document.textures).map((t) => [
      t.source.key,
      { bytes: canonicalTextureBytes(project.document, t), contentType: t.source.contentType },
    ]),
  );
  const bundle = await compileProjectBundleResolved(
    project,
    readExportAdapterInput({ target: 'glb', modelPath: 'stepbox' }),
    { resolveBlob: async (blob) => textures.get(blob.key) ?? null },
  );
  const glbFile = bundle.files.find((f) => f.kind === 'binary' && f.path.endsWith('.glb'));
  assert.ok(glbFile?.kind === 'binary');
  const anims =
    parseGlbContainer<{ animations: { name: string; samplers: { interpolation: string }[] }[] }>(
      glbFile.data,
    )!.gltf.animations ?? [];
  const posStepAnim = anims.find((a) => a.name === 'pos_step_only');
  assert.ok(posStepAnim?.samplers.every((s) => s.interpolation === 'STEP'));
  const mixedAnim = anims.find((a) => a.name === 'mixed_all');
  assert.equal(mixedAnim?.samplers.length, 3);
  assert.ok(mixedAnim?.samplers.every((s) => s.interpolation === 'LINEAR'));
  // Two authored STEP changes in one Float32 bucket survive canonical lowering,
  // but cannot both be represented in a glTF input accessor.
  const collisionProject = exportProject(
    SOURCE.replace(
      POS_STEP_MOTION,
      `motion pos_step_only : Rig {
        duration = 2s; fps = 20; loop = once; rest_relative = true;
        track root.position {
          key 0s = (0u, 0u, 0u) step;
          key 1s = (1u, 0u, 0u) step;
          key 1.00000002s = (2u, 0u, 0u) step;
        }
      }`,
    ),
    'step-collision',
  );
  const collisionClip = Object.values(collisionProject.document.animations).find(
    (c) => c.name === 'pos_step_only',
  )!;
  const collisionChannel = Object.values(collisionClip.channels).find(
    (c) => c.property === 'position',
  )!;
  assert.deepEqual(
    collisionChannel.keys.map((k) => [k.timeSeconds, k.value, k.interpolation]),
    [
      [0, [0, 0, 0], 'step'],
      [1, [1, 0, 0], 'step'],
      [1.00000002, [2, 0, 0], 'step'],
    ],
  );
  assert.equal(Math.fround(1.00000002), 1);
  await assert.rejects(
    () =>
      compileProjectBundleResolved(
        collisionProject,
        readExportAdapterInput({ target: 'glb', modelPath: 'stepbox' }),
        { resolveBlob: async (blob) => textures.get(blob.key) ?? null },
      ),
    (err: unknown) =>
      err instanceof ProjectExportError &&
      err.findings.some(
        (finding) =>
          finding.code === 'animation.key_order' &&
          finding.severity === 'error' &&
          finding.path === `animations.${collisionClip.id}.channels.${collisionChannel.id}` &&
          finding.clipIds?.includes(collisionClip.id) &&
          finding.entityIds?.includes(collisionChannel.targetNodeId) &&
          finding.message.includes('[1, 1.00000002]') &&
          finding.message.includes('Float32'),
      ),
  );

  // A redundant STEP sample in the same bucket can still be optimized away.
  const optimized = optimizeGltfAnimationSamples(collisionChannel, {
    times: [0, 1, 1.00000002, 2],
    values: [0, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0],
    componentCount: 3,
    interpolation: 'STEP',
  });
  assert.deepEqual(optimized.times, [0, 1, 2]);
  assert.deepEqual(optimized.values, [0, 0, 0, 1, 0, 0, 1, 0, 0]);
})();
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);

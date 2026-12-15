import { dressingSource } from '../support/fixtures';
import { INDEX_SOURCE, INDEX_PATH } from '../support/defaults';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { effectRules } from '../../../../packages/library/sdk/spec/ambient';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import {
  WORLD_HEIGHT_BIN_LAYOUT,
  WORLD_MANIFEST_SCHEMA_VERSION,
  readWorldManifest,
  type WorldAmbientEmitter,
} from '../../../../packages/library/sdk/spec/worldManifest';
import {
  AMBIENT_ENGINE_KINEMATICS,
  createWorldLifeController,
  createWorldParticlesController,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { generateRuntimeSdk } from '../../src';
import { resolveWorldAmbient } from '../../src/compiler/world/ambientDesign';

import { pickWorldAmbientPresets } from '../../src/compiler/world/village/ambient';
import {
  ALL_STD_PRESETS,
  REPO_ROOT,
  STD_AMBIENT_PATH,
  STD_AMBIENT_SOURCE,
  cameraLookingAt,
} from '../support/worldparticles';

// 1. AC 1: createLifeSmoke and ashfoxWorldSmoke are completely deleted from Three SDK and output.
const testHardCutNoCreateLifeSmoke = (): void => {
  const threeDir = path.join(REPO_ROOT, 'packages/library/sdk/three');
  const files = (fs.readdirSync(threeDir, { recursive: true }) as string[]).filter(
    (f) => f.endsWith('.ts') || f.endsWith('.glsl'),
  );
  for (const rel of files) {
    const src = fs.readFileSync(path.join(threeDir, rel), 'utf8');
    assert.doesNotMatch(
      src,
      /\b(createLifeSmoke|ashfoxWorldSmoke|lifeSmokeVertex|lifeSmokeFragment)\b/,
      rel,
    );
    assert.doesNotMatch(src, /\bAMBIENT_RUNTIME_PRESETS\b/, `${rel} has no duplicate preset table`);
  }
  const generated = generateRuntimeSdk('three', ['m']).find(
    (f) => f.fileName === 'ashfox-three.ts',
  );
  assert.ok(generated, 'generated ashfox-three.ts exists');
  assert.doesNotMatch(generated.content, /\b(createLifeSmoke|ashfoxWorldSmoke)\b/);
  assert.doesNotMatch(generated.content, /\bAMBIENT_RUNTIME_PRESETS\b/);
  assert.match(generated.content, /\bcreateWorldParticlesController\b/);
  assert.match(generated.content, /\bashfoxParticleIntegrate\b/);
};

// 2. Finding 5: Authored preset roundtrip from std/core/vfx/ambient.ashfox reaches renderer;
// engine-only kinematics remain distinct and missing presets fail closed.
const testAuthoredPresetRoundtripReachesRenderer = (): void => {
  for (const id of Object.keys(effectRules) as (keyof typeof effectRules)[]) {
    const k = AMBIENT_ENGINE_KINEMATICS[id];
    assert.ok(Number.isFinite(k.initSpeedY) && Number.isFinite(k.spreadSpeed), `${id} kinematics`);
    assert.deepEqual(Object.keys(k).sort(), ['initSpeedY', 'spreadSpeed']);
  }

  // Mutate HearthFlame's spawn_rate (14 -> 36) and color_start (#fff0b8 -> #22ccff) in source.
  const modifiedSource = STD_AMBIENT_SOURCE.replace(
    /export design HearthFlame : ambient_effect \{[\s\S]*?\n  \}/,
    (block) =>
      block
        .replace('spawn_rate = 14;', 'spawn_rate = 36;')
        .replace('color_start = #fff0b8;', 'color_start = #22ccff;'),
  );
  assert.notEqual(modifiedSource, STD_AMBIENT_SOURCE);
  const { ambient } = resolveWorldAmbient('roundtrip.ashfox', (p) =>
    p === INDEX_PATH
      ? INDEX_SOURCE
      : (dressingSource(p) ?? (p === STD_AMBIENT_PATH ? modifiedSource : undefined)),
  );
  const emitter: WorldAmbientEmitter = {
    preset: 'hearth_flame',
    shape: 'point',
    position: [0, 2, -10],
    rateScale: 1,
    seed: 'hearth_roundtrip',
    stageMask: 15,
  };
  const ambientPresets = pickWorldAmbientPresets(ambient, [emitter]);
  // Validate canonical wire contract carries the resolved preset.
  readWorldManifest({
    schemaVersion: WORLD_MANIFEST_SCHEMA_VERSION,
    id: 'roundtrip_world',
    size: 64,
    chunkSize: 64,
    chunksPerAxis: 1,
    seaLevel: 0,
    heightMin: 0,
    heightMax: 16,
    heightBin: {
      layout: WORLD_HEIGHT_BIN_LAYOUT,
      samplesPerAxis: 4,
      spacing: 16,
      decodeMin: 0,
      decodeMax: 16,
    },
    chunks: [{ cx: 0, cz: 0 }],
    worldState: {
      defaultStage: 'noon',
      timeStages: [],
      life: {
        ambientPresets,
        ambientEmitters: [emitter],
        residentModels: [],
        residents: [],
        animals: [],
        flocks: [],
      },
    },
  });

  const life = createWorldLifeController(
    new THREE.Group(),
    {
      ambientPresets,
      ambientEmitters: [emitter],
      residentModels: [],
      residents: [],
      animals: [],
      flocks: [],
    },
    { proxies: false, quality: 'high' },
  );
  life.update(0.016, 'noon', { x: 0, z: 0 }, { x: 0, z: 0 });
  const mesh = life.group.getObjectByName('ashfoxWorldParticles_puff_additive') as THREE.Mesh;
  assert.ok(mesh instanceof THREE.Mesh);
  // round(36 * 0.75 * 1) = 27 (vs default round(14 * 0.75) = 11).
  assert.equal(
    (mesh.geometry as THREE.InstancedBufferGeometry).instanceCount,
    27,
    'modified spawn_rate reaches renderer instanceCount',
  );
  const tex = (mesh.material as THREE.ShaderMaterial).uniforms.uEmitterTex!
    .value as THREE.DataTexture;
  const data = tex.image.data as Float32Array;
  const expectedColor = new THREE.Color('#22ccff');
  assert.ok(
    Math.abs(data[16]! - expectedColor.r) < 1e-4 &&
      Math.abs(data[17]! - expectedColor.g) < 1e-4 &&
      Math.abs(data[18]! - expectedColor.b) < 1e-4,
    'modified color_start reaches renderer uEmitterTex',
  );
  life.dispose();

  // Fail-closed: omitting required preset throws instead of falling back to a hidden copy.
  assert.throws(
    () =>
      createWorldParticlesController(new THREE.Group(), [emitter], {
        quality: 'high',
      }),
    /missing resolved ambient preset "hearth_flame"/,
  );
};

// 7. Finding 4: Valid large manifest (> 4096 emitters) packs 2D emitter texture within WebGL limits.
const testLargeManifestExceedsSingleAxisTexLimit = (): void => {
  const count = 5000;
  const emitters: WorldAmbientEmitter[] = Array.from({ length: count }, (_, i) => ({
    preset: i % 2 === 0 ? 'ember' : 'hearth_flame',
    shape: 'point',
    position: [i * 2, 2, 0],
    rateScale: 1,
    seed: `large_${i}`,
    stageMask: 15,
  }));
  const root = new THREE.Group();
  const ctrl = createWorldParticlesController(root, emitters, {
    quality: 'balanced',
    presets: ALL_STD_PRESETS,
  });
  const mesh = ctrl.group.children[0] as THREE.Mesh;
  const mat = mesh.material as THREE.ShaderMaterial;
  const tex = mat.uniforms.uEmitterTex!.value as THREE.DataTexture;
  const texSize = mat.uniforms.uEmitterTexSize!.value as THREE.Vector2;
  assert.ok(
    tex.image.width <= 4096 && tex.image.height <= 4096,
    `2D emitter texture ${tex.image.width}x${tex.image.height} stays within 4096x4096`,
  );
  assert.equal(texSize.x, tex.image.width);
  assert.equal(texSize.y, tex.image.height);
  assert.ok(tex.image.width * tex.image.height >= count * 8);

  // Camera near the last emitter (#4999 at x = 9998) sees it and stays within budgets.
  const cam = cameraLookingAt([9998, 2, 8], [9998, 2, 0]);
  ctrl.update(0.016, 'noon', { x: 0, z: 0 }, undefined, cam);
  const stats = ctrl.getStats();
  assert.ok(stats.visibleEmitters > 0 && stats.visibleParticles > 0);
  assert.ok(
    stats.drawCalls <= 8 &&
      stats.visibleParticles <= LOOK_QUALITY_TIERS.balanced.ambientParticlesMax,
  );
  // Verify emitter #4999 position is encoded at its exact linear texel offset.
  const data = tex.image.data as Float32Array;
  const lastBase = (count - 1) * 8 * 4;
  assert.equal(data[lastBase + 0], (count - 1) * 2);
  ctrl.dispose();
};

// 8. Stage masks fade over exactly 2.0 s, weather gating silences rain/snow in clear weather.
const testStageFadeAndWeatherGating = (): void => {
  const emitters: WorldAmbientEmitter[] = [
    {
      preset: 'firefly',
      shape: 'box',
      min: [-4, 0, -4],
      max: [4, 4, 4],
      rateScale: 1,
      seed: 'meadow_firefly',
      stageMask: 8,
    },
    {
      preset: 'leaf_fall',
      shape: 'box',
      min: [-4, 0, -4],
      max: [4, 6, 4],
      rateScale: 1,
      seed: 'forest_leaf',
      stageMask: 3,
    },
    {
      preset: 'rain',
      shape: 'box',
      min: [-10, 0, -10],
      max: [10, 20, 10],
      rateScale: 1,
      seed: 'weather_rain',
      stageMask: 15,
    },
    {
      preset: 'snow',
      shape: 'box',
      min: [-10, 0, -10],
      max: [10, 20, 10],
      rateScale: 1,
      seed: 'weather_snow',
      stageMask: 15,
    },
  ];
  const root = new THREE.Group();
  const ctrl = createWorldParticlesController(root, emitters, {
    quality: 'high',
    presets: ALL_STD_PRESETS,
  });
  ctrl.update(0.016, 'noon', { x: 1, z: 0 }, { x: 0, z: 0 }, undefined, undefined, 'clear');
  const fireflyMesh = ctrl.group.getObjectByName(
    'ashfoxWorldParticles_puff_additive',
  ) as THREE.Mesh;
  const leafMesh = ctrl.group.getObjectByName(
    'ashfoxWorldParticles_cross_card_alpha',
  ) as THREE.Mesh;
  const rainMesh = ctrl.group.getObjectByName('ashfoxWorldParticles_shard_alpha') as THREE.Mesh;
  assert.equal(ctrl.getStats().totalEmitters, 4, 'ambient controller keeps localized rain/snow');
  assert.equal((fireflyMesh.geometry as THREE.InstancedBufferGeometry).instanceCount, 0);
  assert.ok((leafMesh.geometry as THREE.InstancedBufferGeometry).instanceCount > 0);
  assert.equal((rainMesh.geometry as THREE.InstancedBufferGeometry).instanceCount, 0);

  const uStage = (fireflyMesh.material as THREE.ShaderMaterial).uniforms.uStage!
    .value as THREE.Vector4;
  ctrl.update(1.0, 'night', { x: 1, z: 0 }, { x: 0, z: 0 }, undefined, undefined, 'clear');
  assert.ok(Math.abs(uStage.y - 0.5) < 1e-6 && Math.abs(uStage.w - 0.5) < 1e-6);
  assert.ok((fireflyMesh.geometry as THREE.InstancedBufferGeometry).instanceCount > 0);
  ctrl.update(1.0, 'night', { x: 1, z: 0 }, { x: 0, z: 0 }, undefined, undefined, 'clear');
  assert.ok(Math.abs(uStage.y) < 1e-6 && Math.abs(uStage.w - 1) < 1e-6);
  assert.equal((leafMesh.geometry as THREE.InstancedBufferGeometry).instanceCount, 0);

  ctrl.update(0.016, 'night', { x: 3, z: 2 }, { x: 0, z: 0 }, undefined, undefined, 'rain');
  assert.ok((rainMesh.geometry as THREE.InstancedBufferGeometry).instanceCount > 0);
  ctrl.dispose();
};

const testParticleClock = (): void => {
  const ctrl = createWorldParticlesController(
    new THREE.Group(),
    [
      {
        preset: 'ember',
        shape: 'point',
        position: [0, 0, 0],
        rateScale: 1,
        seed: 'clock',
        stageMask: 15,
      },
    ],
    { presets: ALL_STD_PRESETS },
  );
  const mesh = ctrl.group.children[0] as THREE.Mesh;
  const time = (mesh.material as THREE.ShaderMaterial).uniforms.uTime!;
  for (let i = 0; i < 60; i += 1) ctrl.update(0.016, 'noon');
  assert.ok(Math.abs(time.value - 0.96) < 1e-9);
  ctrl.update(0.125, 'noon');
  ctrl.update(0.125, 'noon');
  assert.ok(Math.abs(time.value - 1.21) < 1e-9, 'variable timesteps retain accumulated time');
  const cloned = THREE.UniformsUtils.clone({ uTime: time });
  assert.equal(cloned.uTime!.value, time.value, 'the clock remains a cloneable Three uniform');
  ctrl.dispose();
};

testHardCutNoCreateLifeSmoke();
testAuthoredPresetRoundtripReachesRenderer();
testLargeManifestExceedsSingleAxisTexLimit();
testStageFadeAndWeatherGating();
testParticleClock();
console.log('worldparticles tests ok');

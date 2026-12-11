import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import * as THREE from 'three';

import { AMBIENT_PRESET_IDS } from '../../../../library/sdk/spec/ambient';
import { LOOK_QUALITY_TIERS, type LookQualityTier } from '../../../../library/sdk/spec/look';
import type { WorldAmbientEmitter } from '../../../../library/sdk/spec/worldManifest';
import {
  AMBIENT_RUNTIME_PRESETS,
  createWorldParticlesController,
} from '../../../../library/sdk/three/adapters/v185';
import { generateRuntimeSdk } from '../../src';
import { resolveWorldAmbient } from '../../src/compiler/world/ambientDesign';
import {
  WORLD_AMBIENT_STD_MODULE,
  virtualLibraryLogicalPath,
} from '../../src/project/stdlib/resolve';
import { compileShowcaseWorld } from '../support/showworld';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const TIERS: readonly LookQualityTier[] = ['ultra', 'high', 'balanced', 'mobile'];

const cameraLookingAt = (
  pos: readonly [number, number, number],
  target: readonly [number, number, number],
): THREE.PerspectiveCamera => {
  const cam = new THREE.PerspectiveCamera(60, 16 / 9, 0.25, 400);
  cam.position.set(pos[0], pos[1], pos[2]);
  cam.lookAt(target[0], target[1], target[2]);
  cam.updateMatrixWorld(true);
  cam.updateProjectionMatrix();
  return cam;
};

// 1. AC 1: createLifeSmoke and ashfoxWorldSmoke are completely deleted from Three SDK and output.
const testHardCutNoCreateLifeSmoke = (): void => {
  const threeDir = path.join(REPO_ROOT, 'library/sdk/three');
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
  }
  const generated = generateRuntimeSdk('three', ['m']).find(
    (f) => f.fileName === 'ashfox-three.ts',
  );
  assert.ok(generated, 'generated ashfox-three.ts exists');
  assert.doesNotMatch(generated.content, /\b(createLifeSmoke|ashfoxWorldSmoke)\b/);
  assert.match(generated.content, /\bcreateWorldParticlesController\b/);
  assert.match(generated.content, /\bashfoxParticleIntegrate\b/);
};

// 2. Preset SSOT parity: runtime preset table matches std/core/vfx/ambient.ashfox exactly.
const testPresetParityWithStdAmbient = (): void => {
  const stdPath = virtualLibraryLogicalPath(WORLD_AMBIENT_STD_MODULE);
  const stdSource = fs.readFileSync(path.join(REPO_ROOT, stdPath), 'utf8');
  const { ambient } = resolveWorldAmbient('parity.ashfox', (p) =>
    p === stdPath ? stdSource : undefined,
  );
  for (const id of AMBIENT_PRESET_IDS) {
    const expected = ambient.presets[id];
    const actual = AMBIENT_RUNTIME_PRESETS[id];
    assert.ok(actual, `preset ${id} exists in runtime table`);
    assert.equal(actual.spawnRate, expected.spawnRate, `${id}.spawnRate`);
    assert.equal(actual.lifetime, expected.lifetime, `${id}.lifetime`);
    assert.equal(actual.sizeStart, expected.sizeStart, `${id}.sizeStart`);
    assert.equal(actual.sizeEnd, expected.sizeEnd, `${id}.sizeEnd`);
    assert.equal(actual.colorStart, expected.colorStart, `${id}.colorStart`);
    assert.equal(actual.colorEnd, expected.colorEnd, `${id}.colorEnd`);
    assert.equal(actual.alphaStart, expected.alphaStart, `${id}.alphaStart`);
    assert.equal(actual.alphaEnd, expected.alphaEnd, `${id}.alphaEnd`);
    assert.equal(actual.blend, expected.blend, `${id}.blend`);
    assert.equal(actual.buoyancy, expected.buoyancy, `${id}.buoyancy`);
    assert.equal(actual.drag, expected.drag, `${id}.drag`);
    assert.equal(actual.windCoupling, expected.windCoupling, `${id}.windCoupling`);
    assert.equal(actual.curlStrength, expected.curlStrength, `${id}.curlStrength`);
    assert.equal(actual.lit, expected.lit, `${id}.lit`);
    assert.equal(actual.emissiveGain, expected.emissiveGain, `${id}.emissiveGain`);
    assert.equal(actual.softFade, expected.softFade, `${id}.softFade`);
    assert.equal(actual.sprite, expected.sprite, `${id}.sprite`);
  }
};

// 3. AC 2: Per-tier budgets and <= 8 draw calls on densest showcase worlds and a dense stress set.
const testTierBudgetsAndDrawCalls = (): readonly WorldAmbientEmitter[] => {
  const worlds = [
    'thornhold_basin',
    'aethelgard_openworld',
    'frostspire_basin',
    'metro_crossing',
  ] as const;
  let densest: readonly WorldAmbientEmitter[] = [];
  for (const id of worlds) {
    const compiled = compileShowcaseWorld(id);
    const emitters = compiled.worldState.life?.ambientEmitters ?? [];
    if (emitters.length > densest.length) densest = emitters;
    const root = new THREE.Group();
    const ctrl = createWorldParticlesController(root, emitters, { quality: 'mobile' });
    for (const tier of TIERS) {
      ctrl.setQuality(tier);
      for (const stage of ['noon', 'golden_hour', 'night']) {
        ctrl.update(2.1, stage, { x: 2.5, z: 1.5 });
        const stats = ctrl.getStats();
        assert.equal(stats.quality, tier);
        assert.ok(
          stats.visibleParticles <= LOOK_QUALITY_TIERS[tier].ambientParticlesMax,
          `${id}/${tier}/${stage}: particles ${stats.visibleParticles} <= ${LOOK_QUALITY_TIERS[tier].ambientParticlesMax}`,
        );
        assert.ok(
          stats.drawCalls <= LOOK_QUALITY_TIERS[tier].ambientDrawCallsMax && stats.drawCalls <= 8,
          `${id}/${tier}/${stage}: drawCalls ${stats.drawCalls} <= 8`,
        );
      }
    }
    ctrl.dispose();
  }
  assert.ok(densest.length > 0, 'showcase worlds produce ambient emitters');

  // Dense stress fixture exceeding mobile (4096) and balanced (16384) budgets across all buckets.
  const stress: WorldAmbientEmitter[] = [];
  for (let i = 0; i < 160; i += 1) {
    const x = ((i % 16) - 8) * 2;
    const z = (Math.floor(i / 16) - 5) * 2;
    stress.push({
      preset: i % 2 === 0 ? 'hearth_flame' : 'ember',
      shape: 'point',
      position: [x, 2, z],
      rateScale: 3,
      seed: `stress_prop_${i}`,
      stageMask: 15,
    });
  }
  for (let i = 0; i < 120; i += 1) {
    stress.push({
      preset: i % 2 === 0 ? 'leaf_fall' : 'firefly',
      shape: 'box',
      min: [-20, 0, -20],
      max: [20, 8, 20],
      rateScale: 4,
      seed: `stress_vol_${i}`,
      stageMask: 15,
    });
  }
  const stressRoot = new THREE.Group();
  const stressCtrl = createWorldParticlesController(stressRoot, stress, { quality: 'mobile' });
  for (const tier of TIERS) {
    stressCtrl.setQuality(tier);
    stressCtrl.update(0.016, 'night', { x: 1, z: 1 }, { x: 0, z: 0 });
    const stats = stressCtrl.getStats();
    assert.ok(
      stats.visibleParticles <= LOOK_QUALITY_TIERS[tier].ambientParticlesMax,
      `stress/${tier}: ${stats.visibleParticles} <= ${LOOK_QUALITY_TIERS[tier].ambientParticlesMax}`,
    );
    assert.ok(stats.drawCalls <= 8, `stress/${tier}: drawCalls ${stats.drawCalls} <= 8`);
  }
  stressCtrl.dispose();
  return densest;
};

// 4. Priority budgeting: prop emitters keep full allocation before area volumes are scaled down.
const testPriorityPropBeforeArea = (): void => {
  const emitters: WorldAmbientEmitter[] = [
    // Area volumes first in input to verify priority sorting puts props ahead.
    ...Array.from({ length: 80 }, (_, i): WorldAmbientEmitter => ({
      preset: 'leaf_fall',
      shape: 'box',
      min: [-12, 0, -12],
      max: [12, 8, 12],
      rateScale: 4,
      seed: `vol_${i}`,
      stageMask: 15,
    })),
    // Prop emitters requesting 10 * 30 = 300 particles total (< mobile 4096).
    ...Array.from({ length: 10 }, (_, i): WorldAmbientEmitter => ({
      preset: 'ember',
      shape: 'point',
      position: [i, 1, 0],
      rateScale: 3,
      seed: `prop_${i}`,
      stageMask: 15,
    })),
  ];
  const root = new THREE.Group();
  const ctrl = createWorldParticlesController(root, emitters, { quality: 'mobile' });
  ctrl.update(0.016, 'noon', { x: 0, z: 0 }, { x: 0, z: 0 });
  const emberMesh = ctrl.group.getObjectByName(
    'ashfoxWorldParticles_voxel_cube_additive',
  ) as THREE.Mesh;
  const leafMesh = ctrl.group.getObjectByName(
    'ashfoxWorldParticles_cross_card_alpha',
  ) as THREE.Mesh;
  const emberCount = (emberMesh.geometry as THREE.InstancedBufferGeometry).instanceCount;
  const leafCount = (leafMesh.geometry as THREE.InstancedBufferGeometry).instanceCount;
  // Each ember requests round(6 * 1.8 * 3) = 32 -> 10 * 32 = 320.
  assert.equal(emberCount, 320, 'prop emitters keep 100% of their requested budget');
  assert.equal(
    emberCount + leafCount,
    LOOK_QUALITY_TIERS.mobile.ambientParticlesMax,
    'area volumes fill only the remaining mobile budget',
  );
  ctrl.dispose();
};

// 5. Frustum culling, distance culling, distance rate scaling, and inside-box containment.
const testFrustumAndDistanceCulling = (): void => {
  const emitters: WorldAmbientEmitter[] = [
    {
      preset: 'chimney_smoke',
      shape: 'point',
      position: [0, 4, -20],
      rateScale: 1,
      seed: 'chimney_cull',
      radius: 0.4,
      stageMask: 15,
    },
    {
      preset: 'leaf_fall',
      shape: 'box',
      min: [-30, 0, -30],
      max: [30, 10, 30],
      rateScale: 1,
      seed: 'forest_box',
      stageMask: 15,
    },
  ];
  const root = new THREE.Group();
  const ctrl = createWorldParticlesController(root, emitters, { quality: 'mobile' });
  const lookingAt = cameraLookingAt([0, 4, 0], [0, 4, -20]);
  ctrl.update(0.016, 'noon', { x: 1, z: 0 }, undefined, lookingAt);
  const fullCount = ctrl.getStats().visibleParticles;
  assert.ok(fullCount > 0 && ctrl.getStats().visibleEmitters === 2);

  // Move camera far away and look away from both emitters.
  const lookingAway = cameraLookingAt([0, 4, 200], [0, 4, 260]);
  ctrl.update(0.016, 'noon', { x: 1, z: 0 }, undefined, lookingAway);
  assert.equal(ctrl.getStats().visibleParticles, 0, 'far behind-camera emitters are culled');
  assert.equal(ctrl.getStats().drawCalls, 0);

  // Single point emitter distance scaling across mobile ambientDistanceM (48 m).
  const ptRoot = new THREE.Group();
  const ptCtrl = createWorldParticlesController(ptRoot, [emitters[0]!], { quality: 'mobile' });
  ptCtrl.update(0.016, 'noon', { x: 0, z: 0 }, { x: 0, z: -20 });
  const nearCount = ptCtrl.getStats().visibleParticles;
  ptCtrl.update(0.016, 'noon', { x: 0, z: 0 }, { x: 0, z: -20 + 38 });
  const midCount = ptCtrl.getStats().visibleParticles;
  ptCtrl.update(0.016, 'noon', { x: 0, z: 0 }, { x: 0, z: -20 + 52 });
  const farCount = ptCtrl.getStats().visibleParticles;
  assert.ok(
    nearCount > midCount && midCount > 0 && farCount === 0,
    `rate scales with distance (${nearCount} > ${midCount} > ${farCount})`,
  );
  ptCtrl.dispose();
  ctrl.dispose();
};

// 6. Stage masks fade over exactly 2.0 s, weather gating silences rain/snow in clear weather.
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
  ];
  const root = new THREE.Group();
  const ctrl = createWorldParticlesController(root, emitters, { quality: 'high' });
  ctrl.update(0.016, 'noon', { x: 1, z: 0 }, { x: 0, z: 0 }, undefined, undefined, 'clear');
  const fireflyMesh = ctrl.group.getObjectByName(
    'ashfoxWorldParticles_puff_additive',
  ) as THREE.Mesh;
  const leafMesh = ctrl.group.getObjectByName(
    'ashfoxWorldParticles_cross_card_alpha',
  ) as THREE.Mesh;
  const rainMesh = ctrl.group.getObjectByName('ashfoxWorldParticles_shard_alpha') as THREE.Mesh;
  assert.equal(
    (fireflyMesh.geometry as THREE.InstancedBufferGeometry).instanceCount,
    0,
    'fireflies sleep at noon',
  );
  assert.ok(
    (leafMesh.geometry as THREE.InstancedBufferGeometry).instanceCount > 0,
    'leaves fall at noon',
  );
  assert.equal(
    (rainMesh.geometry as THREE.InstancedBufferGeometry).instanceCount,
    0,
    'rain silent in clear weather',
  );

  // Transition noon -> night: 1.0 s should be halfway (0.5 / 0.5), 2.0 s complete (0.0 / 1.0).
  const uStage = (fireflyMesh.material as THREE.ShaderMaterial).uniforms.uStage!
    .value as THREE.Vector4;
  ctrl.update(1.0, 'night', { x: 1, z: 0 }, { x: 0, z: 0 }, undefined, undefined, 'clear');
  assert.ok(
    Math.abs(uStage.y - 0.5) < 1e-6 && Math.abs(uStage.w - 0.5) < 1e-6,
    '1 s = halfway through 2 s fade',
  );
  assert.ok((fireflyMesh.geometry as THREE.InstancedBufferGeometry).instanceCount > 0);
  ctrl.update(1.0, 'night', { x: 1, z: 0 }, { x: 0, z: 0 }, undefined, undefined, 'clear');
  assert.ok(Math.abs(uStage.y) < 1e-6 && Math.abs(uStage.w - 1) < 1e-6, '2 s = full transition');
  assert.equal(
    (leafMesh.geometry as THREE.InstancedBufferGeometry).instanceCount,
    0,
    'day leaves faded out at night',
  );

  // Weather gating activates rain when weather === 'rain'.
  ctrl.update(0.016, 'night', { x: 3, z: 2 }, { x: 0, z: 0 }, undefined, undefined, 'rain');
  assert.ok(
    (rainMesh.geometry as THREE.InstancedBufferGeometry).instanceCount > 0,
    'rain active in rain weather',
  );
  ctrl.dispose();
};

// 7. AC 3 (CPU <= 0.2 ms) & AC 5 (zero per-frame allocations) + idempotent disposal.
const testCpuBudgetZeroAllocAndDispose = (densest: readonly WorldAmbientEmitter[]): void => {
  const root = new THREE.Group();
  const ctrl = createWorldParticlesController(root, densest, { quality: 'high' });
  const cam = cameraLookingAt([0, 24, 30], [0, 12, 0]);
  const wind = { x: 2.2, z: 1.4 };
  const skyColor = new THREE.Color('#6ca2df');

  // Warmup JIT and initial bucket upload.
  for (let i = 0; i < 60; i += 1) {
    cam.position.set(Math.sin(i * 0.1) * 40, 24, Math.cos(i * 0.1) * 40);
    cam.lookAt(0, 12, 0);
    cam.updateMatrixWorld(true);
    ctrl.update(0.016, 'noon', wind, cam.position, cam, skyColor, 'clear');
  }

  // Zero TypedArray allocations during steady-state + moving-camera updates.
  let typedArrayAllocs = 0;
  const origF32 = globalThis.Float32Array;
  const origI32 = globalThis.Int32Array;
  const origU8 = globalThis.Uint8Array;
  const wrapCtor = <
    T extends Float32ArrayConstructor | Int32ArrayConstructor | Uint8ArrayConstructor,
  >(
    Ctor: T,
  ): T =>
    new Proxy(Ctor, {
      construct(target, args, newTarget) {
        typedArrayAllocs += 1;
        return Reflect.construct(target, args, newTarget);
      },
    });
  globalThis.Float32Array = wrapCtor(origF32);
  globalThis.Int32Array = wrapCtor(origI32);
  globalThis.Uint8Array = wrapCtor(origU8);

  const frames = 500;
  let elapsedMs = 0;
  try {
    const t0 = performance.now();
    for (let i = 0; i < frames; i += 1) {
      const a = i * 0.05;
      cam.position.set(Math.sin(a) * 45, 22, Math.cos(a) * 45);
      cam.lookAt(0, 10, 0);
      cam.updateMatrixWorld(true);
      ctrl.update(0.016, 'noon', wind, cam.position, cam, skyColor, 'clear');
    }
    elapsedMs = performance.now() - t0;
  } finally {
    globalThis.Float32Array = origF32;
    globalThis.Int32Array = origI32;
    globalThis.Uint8Array = origU8;
  }
  const msPerFrame = elapsedMs / frames;
  assert.equal(typedArrayAllocs, 0, 'zero TypedArray allocations in particle update path');
  assert.ok(msPerFrame <= 0.2, `CPU culling & budget ${msPerFrame.toFixed(4)} ms/frame <= 0.2 ms`);

  // Verify every GPU resource (geometry, material, DataTexture) disposes exactly once.
  const resources = new Set<THREE.BufferGeometry | THREE.Material | THREE.Texture>();
  ctrl.group.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    resources.add(obj.geometry);
    const mat = obj.material as THREE.ShaderMaterial;
    resources.add(mat);
    const tex = mat.uniforms.uEmitterTex?.value;
    if (tex instanceof THREE.Texture) resources.add(tex);
  });
  let disposedCount = 0;
  for (const r of resources)
    r.addEventListener('dispose', () => {
      disposedCount += 1;
    });
  ctrl.dispose();
  ctrl.dispose();
  ctrl.update(0.016, 'noon', wind, cam.position, cam, skyColor, 'clear');
  assert.equal(
    disposedCount,
    resources.size,
    'every geometry, material, and DataTexture disposed once',
  );
  assert.equal(root.children.length, 0);
};

testHardCutNoCreateLifeSmoke();
testPresetParityWithStdAmbient();
const densest = testTierBudgetsAndDrawCalls();
testPriorityPropBeforeArea();
testFrustumAndDistanceCulling();
testStageFadeAndWeatherGating();
testCpuBudgetZeroAllocAndDispose(densest);
console.log('worldparticles tests ok');

import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import v8 from 'node:v8';
import * as THREE from 'three';
import type { WorldAmbientPresetMap } from '../../../../library/sdk/spec/ambient';
import { LOOK_QUALITY_TIERS, type LookQualityTier } from '../../../../library/sdk/spec/look';
import {
  WORLD_HEIGHT_BIN_LAYOUT,
  WORLD_MANIFEST_SCHEMA_VERSION,
  type WorldAmbientEmitter,
} from '../../../../library/sdk/spec/worldManifest';
import {
  createAshfoxRuntime,
  createWorldParticlesController,
} from '../../../../library/sdk/three/adapters/v185';
import { compileShowcaseWorld } from '../support/showworld';
import { ALL_STD_PRESETS, cameraLookingAt } from '../support/worldparticles';

const TIERS: readonly LookQualityTier[] = ['ultra', 'high', 'balanced', 'mobile'];

// 3. AC 2: Per-tier budgets and <= 8 draw calls on densest showcase worlds and a dense stress set.
const testTierBudgetsAndDrawCalls = (): {
  readonly emitters: readonly WorldAmbientEmitter[];
  readonly presets: WorldAmbientPresetMap;
} => {
  const worlds = [
    'thornhold_basin',
    'aethelgard_openworld',
    'frostspire_basin',
    'metro_crossing',
  ] as const;
  let densestEmitters: readonly WorldAmbientEmitter[] = [];
  let densestPresets: WorldAmbientPresetMap = {};
  for (const id of worlds) {
    const compiled = compileShowcaseWorld(id);
    const emitters = compiled.worldState.life?.ambientEmitters ?? [];
    const presets = compiled.worldState.life?.ambientPresets ?? {};
    if (emitters.length > densestEmitters.length) {
      densestEmitters = emitters;
      densestPresets = presets;
    }
    const root = new THREE.Group();
    const ctrl = createWorldParticlesController(root, emitters, {
      quality: 'mobile',
      presets,
    });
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
  assert.ok(densestEmitters.length > 0, 'showcase worlds produce ambient emitters');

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
  const stressCtrl = createWorldParticlesController(stressRoot, stress, {
    quality: 'mobile',
    presets: ALL_STD_PRESETS,
  });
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
  return { emitters: densestEmitters, presets: densestPresets };
};

// 9. AC 3 (CPU <= 0.2 ms) & AC 5 (zero per-frame allocations in integrated world.update) + dispose.
const testCpuBudgetZeroAllocAndDispose = async (densest: {
  readonly emitters: readonly WorldAmbientEmitter[];
  readonly presets: WorldAmbientPresetMap;
}): Promise<void> => {
  const root = new THREE.Group();
  const ctrl = createWorldParticlesController(root, densest.emitters, {
    quality: 'high',
    presets: densest.presets,
  });
  const cam = cameraLookingAt([0, 24, 30], [0, 12, 0]);
  const wind = { x: 2.2, z: 1.4 };
  const skyColor = new THREE.Color('#6ca2df');

  for (let i = 0; i < 60; i += 1) {
    cam.position.set(Math.sin(i * 0.1) * 40, 24, Math.cos(i * 0.1) * 40);
    cam.lookAt(0, 12, 0);
    ctrl.update(0.016, 'noon', wind, cam.position, cam, skyColor, 'clear');
  }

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

  // Finding 6: Integrated world.update(dt, camera) with attached atmosphere allocates neither
  // TypedArrays nor ordinary objects (uses non-allocating atmosphere.getSkyColor()).
  const worldScene = new THREE.Scene();
  const runtime = createAshfoxRuntime({
    scene: worldScene,
    loader: {
      loadAsync: async () => {
        const g = new THREE.Group();
        g.add(new THREE.Mesh(new THREE.PlaneGeometry(64, 64), new THREE.MeshStandardMaterial()));
        return {
          scene: g,
          animations: [],
        } as unknown as Awaited<
          ReturnType<import('three/examples/jsm/loaders/GLTFLoader.js').GLTFLoader['loadAsync']>
        >;
      },
    },
  });
  const world = await runtime.loadWorld('alloc_world', {
    enableAtmosphere: true,
    quality: 'high',
    manifest: {
      schemaVersion: WORLD_MANIFEST_SCHEMA_VERSION,
      id: 'alloc_world',
      size: 64,
      chunkSize: 64,
      chunksPerAxis: 1,
      seaLevel: 0,
      heightMin: 0,
      heightMax: 16,
      horizonFile: 'horizon.glb',
      heightBin: {
        layout: WORLD_HEIGHT_BIN_LAYOUT,
        samplesPerAxis: 4,
        spacing: 16,
        decodeMin: 0,
        decodeMax: 16,
      },
      chunks: [
        {
          cx: 0,
          cz: 0,
          boundsMin: [-32, 0, -32],
          boundsMax: [32, 16, 32],
          heightMin: 0,
          heightMax: 16,
        },
      ],
      worldState: {
        defaultStage: 'noon',
        timeStages: [
          {
            stage: 'noon',
            sunElevationDeg: 55,
            sunAzimuthDeg: 140,
            skyColor: '#4c82c8',
            horizonColor: '#b8d4f0',
            fogColor: '#b8d4f0',
            fogDensity: 0.002,
            ambientRgb: [0.6, 0.65, 0.72],
          },
        ],
        weatherPresets: [],
        nightLights: [],
        life: {
          ambientPresets: densest.presets,
          ambientEmitters: densest.emitters,
          archetypes: [],
          residents: [],
          animals: [],
          flocks: [],
        },
      },
    },
  });
  assert.ok(world.atmosphere, 'world has attached atmosphere');
  assert.equal(
    world.atmosphere.getSkyColor(),
    world.atmosphere.getSkyColor(),
    'getSkyColor returns a stable non-allocating reference',
  );
  // Spy on getWaterEnv to ensure world.update does not call the allocating env snapshot.
  let waterEnvCalls = 0;
  const origGetWaterEnv = world.atmosphere.getWaterEnv;
  (world.atmosphere as { getWaterEnv: typeof origGetWaterEnv }).getWaterEnv = () => {
    waterEnvCalls += 1;
    return origGetWaterEnv();
  };
  const worldCam = cameraLookingAt([0, 12, 20], [0, 8, 0]);
  for (let i = 0; i < 120; i += 1) world.update(0.016, worldCam);
  assert.equal(waterEnvCalls, 0, 'world.update never calls allocating getWaterEnv()');

  // Measure V8 new-space heap growth over 1000 steady-state integrated world.update calls
  // (plus TypedArray constructor proxy). Even one 64 B object/frame would add >= 64 KB.
  const newSpaceUsed = (): number =>
    v8.getHeapSpaceStatistics().find((s) => s.space_name === 'new_space')?.space_used_size ?? 0;
  let integratedTypedAllocs = 0;
  globalThis.Float32Array = new Proxy(origF32, {
    construct(target, args, newTarget) {
      integratedTypedAllocs += 1;
      return Reflect.construct(target, args, newTarget);
    },
  });
  const beforeBytes = newSpaceUsed();
  try {
    for (let i = 0; i < 1000; i += 1) world.update(0.016, worldCam);
  } finally {
    globalThis.Float32Array = origF32;
  }
  const afterBytes = newSpaceUsed();
  const deltaBytes = afterBytes >= beforeBytes ? afterBytes - beforeBytes : 0;
  assert.equal(integratedTypedAllocs, 0, 'zero TypedArray allocations in integrated world.update');
  assert.ok(
    deltaBytes < 16384,
    `integrated world.update new-space growth ${deltaBytes} B over 1000 frames (< 16 KiB)`,
  );
  world.dispose();
  runtime.dispose();
};

const run = async (): Promise<void> => {
  const densest = testTierBudgetsAndDrawCalls();
  await testCpuBudgetZeroAllocAndDispose(densest);
  console.log('worldparticleperf tests ok');
};

const pending = run();
const registry = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (registry) {
  registry.push(pending);
} else {
  pending.catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

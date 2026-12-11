import assert from 'node:assert/strict';
import inspector from 'node:inspector';
import { performance } from 'node:perf_hooks';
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

// 9. AC 3 (CPU <= 0.2 ms) & AC 5 (integrated world.update allocation budgets) + dispose.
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

  // Finding 6: Measure integrated world.update(dt, camera) with attached atmosphere and the
  // non-allocating atmosphere.getSkyColor() path.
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
  const varyingDts = [0.015, 0.016, 0.017, 0.018] as const;
  const stepIntegratedFrame = (frame: number): void => {
    const a = frame * 0.05;
    worldCam.position.set(Math.sin(a) * 20, 12 + Math.sin(a * 0.5) * 2, Math.cos(a) * 20);
    worldCam.lookAt(0, 8, 0);
    worldCam.updateMatrixWorld(true);
    world.update(varyingDts[frame & 3]!, worldCam);
  };
  for (let i = 0; i < 120; i += 1) stepIntegratedFrame(i);
  assert.equal(waterEnvCalls, 0, 'world.update never calls allocating getWaterEnv()');

  // Use V8's allocation sampling profiler with GC'd objects included so transient per-frame
  // allocations collected by minor/major GC cannot hide behind net heap occupancy.
  const session = new inspector.Session();
  session.connect();
  const post = <T = void>(method: string, params?: Record<string, unknown>): Promise<T> =>
    new Promise((resolve, reject) => {
      session.post(method, params, (err, res) => (err ? reject(err) : resolve(res as T)));
    });
  type SamplingNode = {
    readonly id: number;
    readonly callFrame: { readonly functionName: string; readonly url: string };
    readonly children?: readonly SamplingNode[];
  };
  type SamplingProfile = {
    readonly head: SamplingNode;
    readonly samples?: readonly { readonly size: number; readonly nodeId: number }[];
  };
  const ALLOCATION_ALLOWLIST = [
    '/node_modules/three/examples/jsm/csm/CSM.js', // temporary until #1229
  ];
  type AllocationSite = {
    readonly modulePath: string;
    readonly name: string;
    readonly inProbe: boolean;
  };
  const collectWorldUpdateIds = (
    node: SamplingNode,
    inUpdate: boolean,
    ownerModule: string,
    inProbe: boolean,
    out: Map<number, AllocationSite>,
  ): void => {
    const url = node.callFrame.url.replace(/\\/g, '/');
    const fn = node.callFrame.functionName;
    const nextUpdate = inUpdate || (url.endsWith('/world.ts') && fn === 'update');
    // Native frames (including Math.min/max/sqrt) have no URL: attribute them to their caller's
    // module, but never exempt callees that have a module of their own.
    const modulePath = url || ownerModule;
    const nextProbe =
      inProbe || (url.endsWith('/worldparticleperf.test.ts') && fn === 'allocationProbe');
    if (nextUpdate) {
      out.set(node.id, { modulePath, name: fn || '(anon)', inProbe: nextProbe });
    }
    for (const child of node.children ?? []) {
      collectWorldUpdateIds(child, nextUpdate, modulePath, nextProbe, out);
    }
  };
  const measureIntegratedUpdateBytes = async (fn: () => void) => {
    await post('HeapProfiler.startSampling', {
      samplingInterval: 64,
      includeObjectsCollectedByMajorGC: true,
      includeObjectsCollectedByMinorGC: true,
    });
    fn();
    const { profile } = await post<{ readonly profile: SamplingProfile }>(
      'HeapProfiler.stopSampling',
    );
    const ids = new Map<number, AllocationSite>();
    collectWorldUpdateIds(profile.head, false, '', false, ids);
    let addonBytes = 0;
    let particleBytes = 0;
    let probeBytes = 0;
    const bySite = new Map<string, number>();
    for (const sample of profile.samples ?? []) {
      const site = ids.get(sample.nodeId);
      if (!site) continue;
      if (site.inProbe) probeBytes += sample.size;
      if (ALLOCATION_ALLOWLIST.some((path) => site.modulePath.endsWith(path))) {
        addonBytes += sample.size;
      } else {
        if (site.modulePath.endsWith('/library/sdk/three/core/worldParticles.ts')) {
          particleBytes += sample.size;
        }
        const key = `${site.modulePath}:${site.name}`;
        bySite.set(key, (bySite.get(key) ?? 0) + sample.size);
      }
    }
    return { addonBytes, particleBytes, probeBytes, bySite };
  };

  let integratedTypedAllocs = 0;
  let integratedAlloc: Awaited<ReturnType<typeof measureIntegratedUpdateBytes>>;
  const origF64 = globalThis.Float64Array;
  const wrapIntegratedCtor = <
    T extends
      | Float32ArrayConstructor
      | Float64ArrayConstructor
      | Int32ArrayConstructor
      | Uint8ArrayConstructor,
  >(
    Ctor: T,
  ): T =>
    new Proxy(Ctor, {
      construct(target, args, newTarget) {
        integratedTypedAllocs += 1;
        return Reflect.construct(target, args, newTarget);
      },
    });
  const integratedFrames = 1000;
  const runIntegratedWorldUpdateLoop = (startFrame: number): void => {
    for (let i = 0; i < integratedFrames; i += 1) stepIntegratedFrame(startFrame + i);
  };

  try {
    await post('HeapProfiler.enable');
    // Warm up the moving-camera, varying-dt integrated loop so JIT compilation settles
    // before measuring steady-state allocations (never mutate methods before measuring).
    for (let w = 0; w < 3; w += 1) runIntegratedWorldUpdateLoop(120 + w * 1000);

    globalThis.Float32Array = wrapIntegratedCtor(origF32);
    globalThis.Float64Array = wrapIntegratedCtor(origF64);
    globalThis.Int32Array = wrapIntegratedCtor(origI32);
    globalThis.Uint8Array = wrapIntegratedCtor(origU8);
    try {
      integratedAlloc = await measureIntegratedUpdateBytes(() =>
        runIntegratedWorldUpdateLoop(4000),
      );
    } finally {
      globalThis.Float32Array = origF32;
      globalThis.Float64Array = origF64;
      globalThis.Int32Array = origI32;
      globalThis.Uint8Array = origU8;
    }

    // Positive control: verify the exact same gate detects a deliberately introduced transient
    // per-update object allocation (e.g. cloning skyColor) and a transient TypedArray allocation
    // even when minor GC collects every instance.
    const atmoMutable = world.atmosphere as { getSkyColor: () => THREE.Color };
    const origGetSkyColor = atmoMutable.getSkyColor;
    let transientSink: unknown = null;
    try {
      atmoMutable.getSkyColor = function allocationProbe() {
        const cloned = origGetSkyColor().clone();
        transientSink = cloned;
        return cloned;
      };
      const transientObj = await measureIntegratedUpdateBytes(() =>
        runIntegratedWorldUpdateLoop(5000),
      );
      assert.ok(
        transientObj.probeBytes > 24576 && transientSink !== null,
        `integrated gate detects transient per-update object allocation (${transientObj.probeBytes} B > 24 KiB)`,
      );

      atmoMutable.getSkyColor = function allocationProbe() {
        transientSink = new origF32(4);
        return origGetSkyColor();
      };
      const transientTyped = await measureIntegratedUpdateBytes(() =>
        runIntegratedWorldUpdateLoop(6000),
      );
      assert.ok(
        transientTyped.probeBytes > 24576,
        `integrated gate detects transient per-update TypedArray allocation (${transientTyped.probeBytes} B > 24 KiB)`,
      );
    } finally {
      atmoMutable.getSkyColor = origGetSkyColor;
    }
  } finally {
    session.disconnect();
  }
  assert.equal(integratedTypedAllocs, 0, 'zero TypedArray allocations in integrated world.update');
  console.log(
    `integrated world.update over ${integratedFrames} frames: vendored CSM addon ${integratedAlloc.addonBytes} B (reported only), particle-owned ${integratedAlloc.particleBytes} B`,
  );
  const particleSites = [...integratedAlloc.bySite].filter(([site]) =>
    site.includes('/library/sdk/three/core/worldParticles.ts:'),
  );
  assert.equal(
    integratedAlloc.particleBytes,
    0,
    `zero particle-owned allocations (${particleSites.map(([site, bytes]) => `${site}=${bytes}B`).join(', ')})`,
  );
  for (const [site, bytes] of integratedAlloc.bySite) {
    assert.ok(
      bytes <= integratedFrames * 16 * 1024,
      `integrated world.update ${site}: ${bytes / integratedFrames} B/frame <= 16 KiB/frame`,
    );
  }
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

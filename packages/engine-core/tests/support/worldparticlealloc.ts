import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import inspector from 'node:inspector';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { WorldAmbientPresetMap } from '../../../../packages/library/sdk/spec/ambient';
import {
  WORLD_HEIGHT_BIN_LAYOUT,
  WORLD_MANIFEST_SCHEMA_VERSION,
  type WorldAmbientEmitter,
} from '../../../../packages/library/sdk/spec/worldManifest';
import { createAshfoxRuntime } from '../../../../packages/library/sdk/three/adapters/v185';
import { cameraLookingAt } from './worldparticles';

interface Fixture {
  readonly emitters: readonly WorldAmbientEmitter[];
  readonly presets: WorldAmbientPresetMap;
}

type SamplingNode = {
  readonly id: number;
  readonly callFrame: { readonly functionName: string; readonly url: string };
  readonly children: readonly SamplingNode[];
};
type SamplingProfile = {
  readonly head: SamplingNode;
  readonly samples: readonly { readonly size: number; readonly nodeId: number }[];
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
  const nextUpdate =
    inUpdate || (url.endsWith('/packages/library/sdk/three/core/world.ts') && fn === 'update');
  // Native frames (including Math.min/max/sqrt) have no URL: attribute them to their caller's
  // module, but never exempt callees that have a module of their own.
  const modulePath = url || ownerModule;
  const nextProbe = inProbe || (url.endsWith('/worldparticlealloc.ts') && fn === 'allocationProbe');
  if (nextUpdate) {
    out.set(node.id, { modulePath, name: fn || '(anon)', inProbe: nextProbe });
  }
  for (const child of node.children) {
    collectWorldUpdateIds(child, nextUpdate, modulePath, nextProbe, out);
  }
};

const summarizeAllocationProfile = (profile: SamplingProfile) => {
  const ids = new Map<number, AllocationSite>();
  collectWorldUpdateIds(profile.head, false, '', false, ids);
  let addonBytes = 0;
  let particleBytes = 0;
  let probeBytes = 0;
  const bySite = new Map<string, number>();
  for (const sample of profile.samples) {
    const site = ids.get(sample.nodeId);
    if (!site) continue;
    if (site.inProbe) probeBytes += sample.size;
    if (ALLOCATION_ALLOWLIST.some((path) => site.modulePath.endsWith(path))) {
      addonBytes += sample.size;
    } else {
      if (site.modulePath.endsWith('/packages/library/sdk/three/core/worldParticles.ts')) {
        particleBytes += sample.size;
      }
      const key = `${site.modulePath}:${site.name}`;
      bySite.set(key, (bySite.get(key) ?? 0) + sample.size);
    }
  }
  return { addonBytes, particleBytes, probeBytes, bySite };
};

// Deterministic ownership regression: only the SDK world update subtree counts.
const testAllocationAttribution = (): void => {
  const particle = '/packages/library/sdk/three/core/worldParticles.ts';
  const world = '/packages/library/sdk/three/core/world.ts';
  const addon = '/node_modules/three/examples/jsm/csm/CSM.js';
  const frame = (
    id: number,
    url: string,
    functionName: string,
    children: readonly SamplingNode[] = [],
  ): SamplingNode => ({ id, callFrame: { url, functionName }, children });
  const head = frame(0, '', '(root)', [
    frame(1, particle, 'syncParticleBuckets'),
    frame(2, '/other/world.ts', 'update', [frame(3, particle, 'distributeParticleBudget')]),
    frame(4, world, 'update', [
      frame(5, particle, 'syncParticleBuckets', [
        frame(6, '', 'abs'),
        frame(7, addon, 'update', [frame(8, '', 'sqrt')]),
        frame(9, '/three/math.js', 'multiply', [frame(10, '', 'min')]),
      ]),
      frame(11, particle, 'distributeParticleBudget'),
      frame(12, '/worldparticlealloc.ts', 'allocationProbe', [frame(13, '', 'construct')]),
    ]),
  ]);
  const samples = [1, 3, 5, 6, 7, 8, 9, 10, 11, 12, 13].map((nodeId) => ({
    nodeId,
    size: 16,
  }));
  const measured = summarizeAllocationProfile({ head, samples });
  assert.equal(measured.particleBytes, 48, 'direct particle and native child allocations count');
  assert.equal(measured.addonBytes, 32, 'CSM and its native child retain their owner');
  assert.equal(measured.probeBytes, 32, 'positive control counts its own descendants');
  assert.equal(measured.bySite.get('/three/math.js:min'), 16);
  assert.equal(measured.bySite.has(particle + ':syncParticleBuckets'), true);
};

const createIntegratedRuntime = () => {
  const loader = new GLTFLoader();
  return createAshfoxRuntime({
    scene: new THREE.Scene(),
    loader: {
      loadAsync: async () => {
        const gltf = await loader.parseAsync(
          '{"asset":{"version":"2.0"},"scenes":[{}],"scene":0}',
          '',
        );
        gltf.scene.add(
          new THREE.Mesh(new THREE.PlaneGeometry(64, 64), new THREE.MeshStandardMaterial()),
        );
        return gltf;
      },
    },
  });
};

type Runtime = ReturnType<typeof createIntegratedRuntime>;
type World = Awaited<ReturnType<Runtime['loadWorld']>>;
type Atmosphere = NonNullable<World['atmosphere']>;
const INTEGRATED_FRAMES = 1000;

const loadIntegratedWorld = (runtime: Runtime, densest: Fixture) =>
  runtime.loadWorld('alloc_world', {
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

const prepareIntegratedLoop = (world: World, atmosphere: Atmosphere) => {
  assert.equal(
    atmosphere.getSkyColor(),
    atmosphere.getSkyColor(),
    'getSkyColor returns a stable non-allocating reference',
  );
  // Spy on getWaterEnv to ensure world.update does not call the allocating env snapshot.
  let waterEnvCalls = 0;
  const origGetWaterEnv = atmosphere.getWaterEnv;
  (atmosphere as { getWaterEnv: typeof origGetWaterEnv }).getWaterEnv = () => {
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

  return (startFrame: number): void => {
    for (let i = 0; i < INTEGRATED_FRAMES; i += 1) stepIntegratedFrame(startFrame + i);
  };
};

const createAllocationSampler = (session: inspector.Session) => {
  // Use V8's allocation sampling profiler with GC'd objects included so transient per-frame
  // allocations collected by minor/major GC cannot hide behind net heap occupancy.
  const post = <T = void>(method: string, params?: Record<string, unknown>): Promise<T> =>
    new Promise((resolve, reject) => {
      session.post(method, params, (err, res) => (err ? reject(err) : resolve(res as T)));
    });
  const measure = async (fn: () => void) => {
    await post('HeapProfiler.startSampling', {
      samplingInterval: 64,
      includeObjectsCollectedByMajorGC: true,
      includeObjectsCollectedByMinorGC: true,
    });
    fn();
    const { profile } = await post<{ readonly profile: SamplingProfile }>(
      'HeapProfiler.stopSampling',
    );
    return summarizeAllocationProfile(profile);
  };

  return { enable: () => post('HeapProfiler.enable'), measure };
};

type MeasureAllocation = ReturnType<typeof createAllocationSampler>['measure'];

const measureSteadyState = async (
  measure: MeasureAllocation,
  runLoop: (startFrame: number) => void,
) => {
  let integratedTypedAllocs = 0;
  const origF32 = globalThis.Float32Array;
  const origF64 = globalThis.Float64Array;
  const origI32 = globalThis.Int32Array;
  const origU8 = globalThis.Uint8Array;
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
  globalThis.Float32Array = wrapIntegratedCtor(origF32);
  globalThis.Float64Array = wrapIntegratedCtor(origF64);
  globalThis.Int32Array = wrapIntegratedCtor(origI32);
  globalThis.Uint8Array = wrapIntegratedCtor(origU8);
  try {
    // Warm the same camera/dt sequence with all instrumentation already installed.
    // Changing global constructors after warmup can invalidate optimized code.
    for (let w = 0; w < 4; w += 1) runLoop(0);
    integratedTypedAllocs = 0;
    const allocation = await measure(() => runLoop(0));
    assert.equal(
      integratedTypedAllocs,
      0,
      'zero TypedArray allocations in integrated world.update',
    );
    return allocation;
  } finally {
    globalThis.Float32Array = origF32;
    globalThis.Float64Array = origF64;
    globalThis.Int32Array = origI32;
    globalThis.Uint8Array = origU8;
  }
};

const assertTransientControls = async (
  atmosphere: Atmosphere,
  measure: MeasureAllocation,
  runLoop: (startFrame: number) => void,
): Promise<void> => {
  // Positive control: verify the exact same gate detects a deliberately introduced transient
  // per-update object allocation (e.g. cloning skyColor) and a transient TypedArray allocation
  // even when minor GC collects every instance.
  const atmoMutable = atmosphere as { getSkyColor: () => THREE.Color };
  const origGetSkyColor = atmoMutable.getSkyColor;
  let transientSink: unknown = null;
  try {
    atmoMutable.getSkyColor = function allocationProbe() {
      const cloned = origGetSkyColor().clone();
      transientSink = cloned;
      return cloned;
    };
    const transientObj = await measure(() => runLoop(5000));
    assert.ok(
      transientObj.probeBytes > 24576 && transientSink !== null,
      `integrated gate detects transient per-update object allocation (${transientObj.probeBytes} B > 24 KiB)`,
    );

    atmoMutable.getSkyColor = function allocationProbe() {
      transientSink = new Float32Array(4);
      return origGetSkyColor();
    };
    const transientTyped = await measure(() => runLoop(6000));
    assert.ok(
      transientTyped.probeBytes > 24576,
      `integrated gate detects transient per-update TypedArray allocation (${transientTyped.probeBytes} B > 24 KiB)`,
    );
  } finally {
    atmoMutable.getSkyColor = origGetSkyColor;
  }
};

const assertIntegratedBudget = (integratedAlloc: Awaited<ReturnType<MeasureAllocation>>): void => {
  console.log(
    `integrated world.update over ${INTEGRATED_FRAMES} frames: vendored CSM addon ${integratedAlloc.addonBytes} B (reported only), particle-owned ${integratedAlloc.particleBytes} B`,
  );
  const particleSites = [...integratedAlloc.bySite].filter(([site]) =>
    site.includes('/packages/library/sdk/three/core/worldParticles.ts:'),
  );
  assert.equal(
    integratedAlloc.particleBytes,
    0,
    `zero particle-owned allocations (${particleSites.map(([site, bytes]) => `${site}=${bytes}B`).join(', ')})`,
  );
  for (const [site, bytes] of integratedAlloc.bySite) {
    assert.ok(
      bytes <= INTEGRATED_FRAMES * 16 * 1024,
      `integrated world.update ${site}: ${bytes / INTEGRATED_FRAMES} B/frame <= 16 KiB/frame`,
    );
  }
};

const testIntegratedZeroAlloc = async (densest: Fixture): Promise<void> => {
  const runtime = createIntegratedRuntime();
  try {
    const world = await loadIntegratedWorld(runtime, densest);
    try {
      assert.ok(world.atmosphere, 'world has attached atmosphere');
      const runLoop = prepareIntegratedLoop(world, world.atmosphere);
      const session = new inspector.Session();
      session.connect();
      try {
        const { enable, measure } = createAllocationSampler(session);
        await enable();
        const integratedAlloc = await measureSteadyState(measure, runLoop);
        assertIntegratedBudget(integratedAlloc);
        await assertTransientControls(world.atmosphere, measure, runLoop);
      } finally {
        session.disconnect();
      }
    } finally {
      world.dispose();
    }
  } finally {
    runtime.dispose();
  }
};

testAllocationAttribution();
const pending = testIntegratedZeroAlloc(JSON.parse(readFileSync(0, 'utf8')) as Fixture);
pending.catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

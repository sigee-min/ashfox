import assert from 'node:assert/strict';
import path from 'node:path';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import {
  LOOK_QUALITY_TIERS,
  type LookQualityTier,
} from '../../../../packages/library/sdk/spec/look';
import { WORLD_LIGHT_ST_ATTRIBUTE } from '../../../../packages/library/sdk/spec/worldManifest';
import { createAshfoxRuntime } from '../../../../packages/library/sdk/three/adapters/v185';
import type { ThreeCsm } from '../../../../packages/library/sdk/three/core/adapter';
import {
  createTemplateCache,
  type AshfoxTemplate,
  type AshfoxTemplateCache,
} from '../../../../packages/library/sdk/three/core/assets';
import { createWorldStreamer } from '../../../../packages/library/sdk/three/core/worldStream';
import type {
  AshfoxWorldAtmosphere,
  AshfoxWorldManifest,
  AshfoxWorldNightLight,
  AshfoxWorldLoadOptions,
  AshfoxWorldTimeStage,
} from '../../../../packages/library/sdk/three/core/worldTypes';
import { runBrowserModule } from '../support/chromeHarness';
import { registerTest } from '../support/pending';
import { testCamera } from '../support/worldatmo';
import { WORLD_WIRE_FIXTURE } from './worldwirefix';

const noon: AshfoxWorldTimeStage = {
  stage: 'noon',
  sunElevationDeg: 48,
  sunAzimuthDeg: 210,
  skyColor: '#3f78c8',
  horizonColor: '#cfe4f7',
  fogColor: '#cfe4f7',
  fogDensity: 0.0012,
  ambientRgb: [0.86, 0.9, 0.98],
};
const golden = { ...noon, stage: 'golden_hour', sunElevationDeg: 16 };
const night = { ...noon, stage: 'night', sunElevationDeg: -14 };
const lamps: AshfoxWorldNightLight[] = Array.from({ length: 40 }, (_, i) => ({
  id: `lamp_${i}`,
  sourceKind: 'poi',
  fixture: 'street_lamp',
  position: [i % 2 ? 3 : -3, 3, 6 + i * 1.2],
  color: '#ffc27a',
  radius: 12,
  intensity: 45,
  shadow: true,
}));
const manifest: AshfoxWorldManifest = {
  ...WORLD_WIRE_FIXTURE,
  id: 'csm_stream',
  size: 192,
  chunkSize: 64,
  chunksPerAxis: 3,
  horizonFile: 'horizon.glb',
  chunks: [0, 1, 2].map((cx) => ({
    cx,
    cz: 0,
    boundsMin: [cx * 64 - 96, 0, -96],
    boundsMax: [cx * 64 - 32, 16, -32],
    heightMin: 0,
    heightMax: 16,
  })),
  worldState: {
    defaultStage: 'golden_hour',
    timeStages: [noon, golden, night],
    weatherPresets: [],
    nightLights: lamps,
    urbanStageLighting: true,
    maxPointLights: 32,
  },
  atmosphere: {
    preset: 'golden_hour',
    sunElevationDeg: 16,
    sunAzimuthDeg: 210,
    sunKeyRgb: [1.08, 0.837, 0.449],
    skyBounceRgb: [0.28, 0.4, 0.64],
    groundBounceRgb: [138, 111, 79],
    fogColor: '#cfe4f7',
    fogDensity: 0.0012,
    fogHeightFalloff: 0.01,
    clouds: { altitude: 220, coverage: 0.32 },
    alpenglow: 0.25,
    mieHalo: 0.34,
    exposureEv: -0.5,
    grade: {
      warmRgb: [255, 226, 184],
      coolRgb: [168, 196, 236],
    },
    blockLightRgb: [255, 194, 122],
    nightEmissiveGain: 1,
  },
};

const makeLoader = async () => {
  const empty = await new GLTFLoader().parseAsync(
    '{"asset":{"version":"2.0"},"scenes":[{}],"scene":0}',
    '',
  );
  return {
    loadAsync: async (url: string) => {
      const scene = new THREE.Group();
      if (url.startsWith('chunks/')) {
        const geometry = new THREE.BoxGeometry();
        if (!url.includes('c_0_0')) {
          geometry.setAttribute(
            WORLD_LIGHT_ST_ATTRIBUTE.toLowerCase(),
            new THREE.Uint8BufferAttribute(
              new Uint8Array(geometry.attributes.position!.count * 4),
              4,
              false,
            ),
          );
        }
        const mesh = new THREE.Mesh(
          geometry,
          new THREE.MeshStandardMaterial({
            name: 'shared_prop',
            map: new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1),
          }),
        );
        mesh.name = 'prop';
        scene.add(mesh);
      } else {
        scene.add(new THREE.Mesh(new THREE.PlaneGeometry(8, 8), new THREE.MeshBasicMaterial()));
      }
      return { ...empty, scene };
    },
  };
};

function pointLights(root: THREE.Object3D): THREE.PointLight[] {
  return root
    .getObjectByName('ashfoxWorldLights')!
    .children.filter((obj): obj is THREE.PointLight => obj instanceof THREE.PointLight);
}

const assertLoadBudgets = async (): Promise<void> => {
  const conflicting = {
    quality: 'ultra' as const,
    maxLights: 32,
    shadowLights: 2 as const,
  };
  const cases: readonly {
    readonly runtimeQuality?: LookQualityTier;
    readonly options: AshfoxWorldLoadOptions;
    readonly cap?: number;
    readonly shadows?: number;
    readonly tier: LookQualityTier;
  }[] = [
    { options: {}, tier: 'balanced' },
    {
      options: {
        manifest: {
          ...manifest,
          worldState: { ...manifest.worldState!, maxPointLights: undefined },
        },
      },
      tier: 'balanced',
    },
    {
      options: {
        manifest: {
          ...manifest,
          worldState: { ...manifest.worldState!, maxPointLights: 5 },
        },
        quality: 'high',
      },
      cap: 5,
      tier: 'high',
    },
    {
      runtimeQuality: 'mobile',
      options: { lighting: { maxLights: 32, shadowLights: 2 } },
      tier: 'mobile',
    },
    {
      runtimeQuality: 'high',
      options: {
        quality: 'mobile',
        lighting: { maxLights: 32, shadowLights: 2 },
      },
      tier: 'mobile',
    },
    {
      options: {
        quality: 'ultra',
        lighting: { maxLights: 3, shadowLights: 0 },
      },
      cap: 3,
      shadows: 0,
      tier: 'ultra',
    },
    {
      options: {
        quality: 'mobile',
        lighting: conflicting,
      },
      tier: 'mobile',
    },
  ];
  for (const { runtimeQuality, options, cap, shadows, tier } of cases) {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();
    camera.lookAt(0, 0, 1);
    const runtime = createAshfoxRuntime({
      scene,
      camera,
      loader: await makeLoader(),
      quality: runtimeQuality,
    });
    try {
      const world = await runtime.loadWorld(manifest.id, {
        manifest,
        streamSidecars: false,
        ...options,
      });
      world.attachAtmosphere(undefined, camera);
      world.setTimeStage('night');
      world.update(0.1, camera);
      const slots = pointLights(world.root);
      const spec = LOOK_QUALITY_TIERS[tier];
      const count = cap ?? spec.maxPointLights;
      assert.equal(slots.length, count);
      assert.equal(slots.filter((light) => light.visible).length, count);
      assert.equal(
        slots.filter((light) => light.castShadow).length,
        shadows ?? spec.shadowedPointLights,
      );
      const cascades = scene
        .getObjectByName('ashfoxWorldAtmosphere')!
        .children.filter((obj): obj is THREE.DirectionalLight =>
          Boolean((obj as THREE.DirectionalLight).isDirectionalLight),
        );
      assert.equal(cascades.length, spec.csmCascades);
    } finally {
      runtime.dispose();
    }
  }
};

const assertStreamVariants = async (): Promise<void> => {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  const runtime = createAshfoxRuntime({
    scene,
    camera,
    loader: await makeLoader(),
  });
  let textureDisposals = 0;
  try {
    const world = await runtime.loadWorld(manifest.id, {
      manifest,
      streamSidecars: false,
    });
    world.attachAtmosphere(undefined, camera);
    const load = async (cx: number) => {
      const chunk = await world.loadChunk(cx, 0);
      const mesh = chunk?.root.getObjectByName('prop');
      assert.ok(mesh instanceof THREE.Mesh && mesh.material instanceof THREE.MeshStandardMaterial);
      return mesh.material as THREE.MeshStandardMaterial;
    };
    const source = await load(0);
    const texture = source.map!;
    assert.ok(texture);
    texture.addEventListener('dispose', () => {
      textureDisposals++;
    });
    const csm = source.userData.__ashfoxCsm as ThreeCsm;
    const baseline = csm.shaders.size;
    assert.ok(csm.shaders.has(source));
    let previous: THREE.Material | undefined;
    for (let cycle = 0; cycle < 4; cycle++) {
      const first = await load(1);
      const second = await load(2);
      assert.notEqual(first, source);
      assert.notEqual(first, previous);
      assert.equal(first, second, 'opposite flags reuse one clone across chunk commits');
      assert.equal(first.map, texture);
      assert.equal(first.defines?.ASHFOX_HAS_LIGHT_BAKE, 1);
      assert.equal(source.defines?.ASHFOX_HAS_LIGHT_BAKE, undefined);
      assert.equal(csm.shaders.size, baseline + 1);
      assert.ok(csm.shaders.has(first));
      first.onBeforeCompile(
        { uniforms: {}, vertexShader: '', fragmentShader: '' } as Parameters<
          THREE.Material['onBeforeCompile']
        >[0],
        {} as THREE.WebGLRenderer,
      );
      assert.ok(csm.shaders.get(first), 'compiled uniforms are registered');
      const loaded = world.getLoadedChunks().find((chunk) => chunk.cx === 2)!;
      world.atmosphere!.prepareRoot(loaded.root);
      assert.equal((loaded.root.getObjectByName('prop') as THREE.Mesh).material, first);
      assert.equal(csm.shaders.size, baseline + 1);
      let disposals = 0;
      first.addEventListener('dispose', () => disposals++);
      assert.equal(world.unloadChunk(1, 0), true);
      assert.equal(disposals, 0);
      assert.ok(csm.shaders.has(first));
      assert.equal(world.unloadChunk(2, 0), true);
      assert.equal(disposals, 1);
      assert.equal(csm.shaders.size, baseline);
      assert.equal(csm.shaders.has(first), false);
      assert.equal(textureDisposals, 0);
      previous = first;
    }
    const final = await load(1);
    let disposed = 0;
    final.addEventListener('dispose', () => disposed++);
    world.dispose();
    assert.equal(disposed, 1, 'world disposal releases the remaining variant');
    assert.equal(csm.shaders.size, 0);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(textureDisposals, 1, 'source template releases its texture');
  } finally {
    runtime.dispose();
  }
};

const assertCommitFailureRollback = async (): Promise<void> => {
  const root = new THREE.Group();
  const waterMeshes = new Set<THREE.Mesh>();
  const activeWindowBindings = new Set<THREE.Object3D>();
  const activeAtmoRoots = new Set<THREE.Object3D>();
  const releasedTemplates: string[] = [];
  const invalidatedTemplates: string[] = [];
  let failBind = false;
  let failPrepareRoot = false;
  let disposed = false;

  const makeChunkScene = () => {
    const group = new THREE.Group();
    const waterMesh = new THREE.Mesh(
      new THREE.BoxGeometry(),
      new THREE.MeshStandardMaterial({ name: 'world_water' }),
    );
    const propMesh = new THREE.Mesh(
      new THREE.BoxGeometry(),
      new THREE.MeshStandardMaterial({ name: 'prop_mat' }),
    );
    group.add(waterMesh, propMesh);
    return group;
  };

  const atmosphereStub: Partial<AshfoxWorldAtmosphere> = {
    prepareRoot: (chunkRoot: THREE.Object3D) => {
      activeAtmoRoots.add(chunkRoot);
      if (failPrepareRoot) throw new Error('injected prepareRoot failure');
    },
    releaseRoot: (chunkRoot: THREE.Object3D) => {
      activeAtmoRoots.delete(chunkRoot);
    },
  };
  const atmosphere = atmosphereStub as AshfoxWorldAtmosphere;

  const templateUrls = new WeakMap<AshfoxTemplate, string>();
  const templates: AshfoxTemplateCache = {
    acquire: async (url: string) => {
      const tpl: AshfoxTemplate = { scene: makeChunkScene(), animations: [] };
      templateUrls.set(tpl, url);
      return tpl;
    },
    instantiate: async (url: string) => {
      const template = await templates.acquire(url);
      return { template, root: template.scene.clone(true) };
    },
    retain: () => {},
    release: (tpl) => {
      releasedTemplates.push(templateUrls.get(tpl) ?? '');
    },
    invalidate: (url) => {
      if (url) invalidatedTemplates.push(url);
    },
    dispose: () => {},
    size: () => 0,
  };

  const streamer = createWorldStreamer({
    manifest,
    worldBaseUrl: 'world/',
    templates,
    fetchFn: undefined,
    root,
    waterMeshes,
    floraTimeUniform: { value: 0 },
    floraClones: new Map(),
    streamSidecars: false,
    getRenderer: () => undefined,
    getAtmosphere: () => atmosphere,
    adoptExportedConfig: () => {},
    onCommitBatch: () => {},
    isDisposed: () => disposed,
    bindWindowMaterials: (chunkRoot) => {
      if (failBind) throw new Error('injected bind failure');
      activeWindowBindings.add(chunkRoot);
      return () => activeWindowBindings.delete(chunkRoot);
    },
  });

  try {
    // (a) Exception during binding before loaded.set: zero leftover state, 1 template release, reload succeeds.
    failBind = true;
    await assert.rejects(() => streamer.loadChunk(0, 0), /injected bind failure/);
    assert.equal(streamer.loaded.size, 0, 'bind failure leaves 0 loaded registrations');
    assert.equal(root.children.length, 0, 'bind failure leaves 0 scene roots');
    assert.equal(waterMeshes.size, 0, 'bind failure leaves 0 water meshes');
    assert.equal(activeWindowBindings.size, 0, 'bind failure leaves 0 window bindings');
    assert.equal(activeAtmoRoots.size, 0, 'bind failure leaves 0 atmosphere roots');
    assert.equal(releasedTemplates.length, 1, 'bind failure releases template exactly once');
    assert.equal(invalidatedTemplates.length, 1, 'bind failure invalidates template once');

    failBind = false;
    const reloadedA = await streamer.loadChunk(0, 0);
    assert.ok(reloadedA, 'reload after bind failure succeeds');
    assert.equal(streamer.loaded.size, 1);
    assert.equal(root.children.length, 1);
    assert.equal(waterMeshes.size, 1);
    assert.equal(activeWindowBindings.size, 1);
    assert.equal(activeAtmoRoots.size, 1);
    assert.equal(streamer.unloadChunk(0, 0), true);
    assert.equal(streamer.loaded.size, 0);
    assert.equal(root.children.length, 0);
    assert.equal(waterMeshes.size, 0);
    assert.equal(activeWindowBindings.size, 0);
    assert.equal(activeAtmoRoots.size, 0);
    assert.equal(releasedTemplates.length, 2, 'unload after reload releases template once');

    // (b) Exception in prepareRoot after loaded.set: zero leftover state, 1 template release, reload succeeds.
    releasedTemplates.length = 0;
    invalidatedTemplates.length = 0;
    failPrepareRoot = true;
    await assert.rejects(() => streamer.loadChunk(0, 0), /injected prepareRoot failure/);
    assert.equal(streamer.loaded.size, 0, 'prepareRoot failure leaves 0 loaded registrations');
    assert.equal(root.children.length, 0, 'prepareRoot failure leaves 0 scene roots');
    assert.equal(waterMeshes.size, 0, 'prepareRoot failure leaves 0 water meshes');
    assert.equal(activeWindowBindings.size, 0, 'prepareRoot failure leaves 0 window bindings');
    assert.equal(activeAtmoRoots.size, 0, 'prepareRoot failure leaves 0 atmosphere roots');
    assert.equal(releasedTemplates.length, 1, 'prepareRoot failure releases template exactly once');
    assert.equal(invalidatedTemplates.length, 1, 'prepareRoot failure invalidates template once');

    failPrepareRoot = false;
    const reloadedB = await streamer.loadChunk(0, 0);
    assert.ok(reloadedB, 'reload after prepareRoot failure succeeds');
    assert.equal(streamer.loaded.size, 1);
    assert.equal(root.children.length, 1);
    assert.equal(waterMeshes.size, 1);
    assert.equal(activeWindowBindings.size, 1);
    assert.equal(activeAtmoRoots.size, 1);
    disposed = true;
    streamer.dispose();
    assert.equal(streamer.loaded.size, 0);
    assert.equal(root.children.length, 0);
    assert.equal(waterMeshes.size, 0);
    assert.equal(activeWindowBindings.size, 0);
    assert.equal(activeAtmoRoots.size, 0);
    assert.equal(releasedTemplates.length, 2, 'dispose after reload releases template once');
  } finally {
    disposed = true;
    streamer.dispose();
  }
};

const assertLateTemplateReleaseOnSidecarAbort = async (): Promise<void> => {
  const flushMicrotasks = async (): Promise<void> => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };
  const empty = await new GLTFLoader().parseAsync(
    '{"asset":{"version":"2.0"},"scenes":[{}],"scene":0}',
    '',
  );

  for (const order of ['abort-before-glb', 'glb-before-abort'] as const) {
    for (const withLiveConsumer of [false, true]) {
      const label = `${order} (liveConsumer=${withLiveConsumer})`;
      const root = new THREE.Group();
      const controller = new AbortController();
      let disposed = false;
      let geometryDisposals = 0;
      let resolveGlb: (() => void) | undefined;
      let glbRequested = false;
      let sidecarRequests = 0;

      const templates = createTemplateCache({
        loadAsync: async () => {
          glbRequested = true;
          await new Promise<void>((resolve) => {
            resolveGlb = resolve;
          });
          const scene = new THREE.Group();
          const geometry = new THREE.BoxGeometry();
          geometry.addEventListener('dispose', () => {
            geometryDisposals++;
          });
          const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ name: 'prop' }));
          mesh.name = 'prop';
          scene.add(mesh);
          return { ...empty, scene };
        },
      });

      const fetchFn: typeof fetch = (_input, init) => {
        sidecarRequests++;
        return new Promise((_resolve, reject) => {
          const onAbort = () => {
            const err = new Error('Sidecar fetch aborted');
            err.name = 'AbortError';
            reject(err);
          };
          if (init?.signal?.aborted) {
            onAbort();
            return;
          }
          init?.signal?.addEventListener('abort', onAbort, { once: true });
        });
      };

      const streamer = createWorldStreamer({
        manifest,
        worldBaseUrl: 'world/',
        templates,
        fetchFn,
        signal: controller.signal,
        root,
        waterMeshes: new Set(),
        floraTimeUniform: { value: 0 },
        floraClones: new Map(),
        streamSidecars: true,
        getRenderer: () => undefined,
        getAtmosphere: () => undefined,
        adoptExportedConfig: () => {},
        onCommitBatch: () => {},
        isDisposed: () => disposed,
        bindWindowMaterials: () => {},
      });

      try {
        const loadPromise = streamer.loadChunk(0, 0);
        const liveConsumerPromise = withLiveConsumer
          ? templates.acquire('world/chunks/c_0_0.glb')
          : undefined;
        await flushMicrotasks();
        assert.equal(glbRequested, true, `${label}: GLB load started`);
        assert.equal(sidecarRequests, 2, `${label}: sidecar fetches pending`);

        if (order === 'abort-before-glb') {
          controller.abort();
          assert.equal(await loadPromise, undefined, `${label}: aborted load settles undefined`);
          resolveGlb!();
        } else {
          resolveGlb!();
          await flushMicrotasks();
          controller.abort();
          assert.equal(await loadPromise, undefined, `${label}: aborted load settles undefined`);
        }

        await flushMicrotasks();
        disposed = true;
        streamer.dispose();
        await flushMicrotasks();

        assert.equal(streamer.loaded.size, 0, `${label}: no chunk mounted`);
        assert.equal(root.children.length, 0, `${label}: no scene root mounted`);
        assert.equal(templates.size(), 0, `${label}: no retained orphan in template cache`);

        if (liveConsumerPromise) {
          const liveTpl = await liveConsumerPromise;
          assert.equal(geometryDisposals, 0, `${label}: live consumer keeps template alive`);
          const liveMesh = liveTpl.scene.getObjectByName('prop');
          assert.ok(liveMesh instanceof THREE.Mesh, `${label}: live consumer scene remains usable`);
          assert.ok(
            liveMesh.geometry.getAttribute('position').count > 0,
            `${label}: live consumer geometry remains readable`,
          );
          templates.release(liveTpl);
          await flushMicrotasks();
        }
        assert.equal(
          geometryDisposals,
          1,
          `${label}: geometry disposed exactly once after last owner releases`,
        );
      } finally {
        disposed = true;
        streamer.dispose();
        templates.dispose();
      }
    }
  }
};

// Real Chrome WebGL2 execution: exposure persistence across stages + all 4 tiers shadow/post lifecycle.
const BROWSER_CSM_STREAM = `
import * as THREE from 'three';
import { LOOK_QUALITY_TIERS, type LookQualityTier } from '../../../../packages/library/sdk/spec/look';
import {
  createAshfoxRuntime,
  createAshfoxWorldAtmosphere,
  createWorldLighting,
} from '../../../../packages/library/sdk/three/adapters/v185';
import type { AshfoxWorldManifest } from '../../../../packages/library/sdk/three/core/worldTypes';

export async function run(arg: { manifest: AshfoxWorldManifest; cameraSpawn: any }) {
  const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
  renderer.setSize(64, 48);
  renderer.shadowMap.enabled = true;
  renderer.debug.checkShaderErrors = true;
  renderer.debug.onShaderError = (gl, p, v, f) => {
    throw new Error((gl.getProgramInfoLog(p) || '') + '\\n' + (gl.getShaderInfoLog(v) || '') + '\\n' + (gl.getShaderInfoLog(f) || ''));
  };
  const gl = renderer.getContext();

  // 1. Default post exposure holds fixed 2^127 across all time stages and restores 1 on dispose.
  const expScene = new THREE.Scene();
  const expCam = new THREE.PerspectiveCamera(46, 64 / 48, 0.25, 500);
  const runtime = createAshfoxRuntime({
    scene: expScene,
    camera: expCam,
    renderer,
    loader: {
      loadAsync: async () => ({
        scene: Object.assign(new THREE.Group(), {
          children: [new THREE.Mesh(new THREE.PlaneGeometry(8, 8), new THREE.MeshBasicMaterial())],
        }),
        animations: [],
      } as never),
    },
  });
  const world = await runtime.loadWorld(arg.manifest.id, {
    manifest: { ...arg.manifest, cameraSpawn: arg.cameraSpawn },
    streamSidecars: false,
  });
  const stageExposures: number[] = [];
  for (const stage of ['golden_hour', 'noon', 'night'] as const) {
    world.setTimeStage(stage);
    world.render(expCam);
    stageExposures.push(renderer.toneMappingExposure);
  }
  world.dispose();
  const restoredExposure = renderer.toneMappingExposure;
  runtime.dispose();

  // 2. All 4 quality tiers render shadows + point-shadow fade + slot reassignment cleanly.
  const tierResults: Record<string, {
    glErr: number;
    incompleteZeroShadow: boolean;
    incompleteLit: boolean;
    completedFullShadow: boolean;
    reassignedSlot: boolean;
    activeMapsAfterMove: number;
    leakedTextures: number;
  }> = {};

  // Warm up Three.js one-time internal renderer texture before per-tier leak accounting.
  {
    const warmScene = new THREE.Scene();
    const warmRoot = new THREE.Group();
    warmScene.add(warmRoot);
    const warmBox = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
    warmRoot.add(warmBox);
    const warmAtmo = createAshfoxWorldAtmosphere(warmScene, renderer, { quality: 'mobile' });
    warmAtmo.attach(warmRoot, expCam);
    warmAtmo.setEnabled(true);
    warmAtmo.update(expCam, 0.1);
    renderer.render(warmScene, expCam);
    warmAtmo.dispose();
    warmBox.geometry.dispose();
    warmBox.material.dispose();
  }

  for (const [tier, spec] of Object.entries(LOOK_QUALITY_TIERS) as [
    LookQualityTier,
    (typeof LOOK_QUALITY_TIERS)[LookQualityTier],
  ][]) {
    const baseTextures = renderer.info.memory.textures;
    const scene = new THREE.Scene();
    const root = new THREE.Group();
    scene.add(root);
    const camera = new THREE.PerspectiveCamera(46, 64 / 48, 0.25, 500);
    camera.position.set(0, 5, 20);
    camera.lookAt(0, 0, 0);
    const casters = [0, 1].map((i) => {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(12, 12, 12), new THREE.MeshStandardMaterial());
      mesh.position.set(i * 2, 3, 20);
      mesh.castShadow = true;
      mesh.frustumCulled = false;
      root.add(mesh);
      return mesh;
    });
    const lighting = createWorldLighting(
      root,
      { ...arg.manifest.worldState!, defaultStage: 'night' },
      { quality: tier },
    );
    const atmo = createAshfoxWorldAtmosphere(scene, renderer, { quality: tier });
    let incompleteZeroShadow = true;
    let incompleteLit = true;
    let completedFullShadow = true;
    let reassignedSlot = true;
    let activeMapsAfterMove = 0;
    try {
      atmo.attach(root, camera);
      atmo.setEnabled(true);
      atmo.update(camera, 0.1);
      lighting.renderPointShadows(renderer, scene, camera);
      renderer.render(scene, camera);
      const slots = root
        .getObjectByName('ashfoxWorldLights')!
        .children.filter((obj): obj is THREE.PointLight => obj instanceof THREE.PointLight);
      const previouslyShadowed = slots.filter((l) => l.castShadow);
      if (spec.pointShadowFacesPerFrame > 0 && spec.pointShadowFacesPerFrame < 6) {
        incompleteZeroShadow = previouslyShadowed.every((l) => l.shadow.intensity === 0);
        incompleteLit = previouslyShadowed.every((l) => l.intensity > 0);
      }
      for (let frame = 1; frame <= 6; frame++) {
        atmo.update(camera, 1 / 60);
        lighting.renderPointShadows(renderer, scene, camera);
        renderer.render(scene, camera);
      }
      completedFullShadow = previouslyShadowed.every(
        (l) => l.shadow.intensity === 1 && !l.shadow.needsUpdate,
      );
      camera.position.z = 25;
      camera.lookAt(0, 0, 0);
      atmo.update(camera, 0.1);
      if (spec.shadowedPointLights > 0) {
        reassignedSlot = previouslyShadowed.some((l) => !l.castShadow);
      }
      lighting.renderPointShadows(renderer, scene, camera);
      renderer.render(scene, camera);
      activeMapsAfterMove = slots.filter((l) => l.shadow.map).length;
    } finally {
      atmo.dispose();
      lighting.dispose();
      for (const c of casters) { c.geometry.dispose(); c.material.dispose(); }
    }
    tierResults[tier] = {
      glErr: gl.getError(),
      incompleteZeroShadow,
      incompleteLit,
      completedFullShadow,
      reassignedSlot,
      activeMapsAfterMove,
      leakedTextures: renderer.info.memory.textures - baseTextures,
    };
  }
  renderer.dispose();
  return { stageExposures, restoredExposure, tierResults };
}
`;

const runAll = async (): Promise<void> => {
  await assertLoadBudgets();
  await assertStreamVariants();
  await assertCommitFailureRollback();
  await assertLateTemplateReleaseOnSidecarAbort();
  const cameraSpawn = testCamera(126.75, {
    preset: 'fixed_exposure',
    ev_compensation: 0.25,
  });
  const res = await runBrowserModule<{
    stageExposures: number[];
    restoredExposure: number;
    tierResults: Record<
      LookQualityTier,
      {
        glErr: number;
        incompleteZeroShadow: boolean;
        incompleteLit: boolean;
        completedFullShadow: boolean;
        reassignedSlot: boolean;
        activeMapsAfterMove: number;
        leakedTextures: number;
      }
    >;
  }>(BROWSER_CSM_STREAM, { manifest, cameraSpawn }, path.resolve(__dirname, '../support'));
  assert.deepEqual(res.stageExposures, [2 ** 127, 2 ** 127, 2 ** 127]);
  assert.equal(res.restoredExposure, 1);
  for (const [tier, spec] of Object.entries(LOOK_QUALITY_TIERS) as [
    LookQualityTier,
    (typeof LOOK_QUALITY_TIERS)[LookQualityTier],
  ][]) {
    const r = res.tierResults[tier];
    assert.equal(r.glErr, 0, `${tier}: zero WebGL2 errors`);
    assert.equal(r.incompleteZeroShadow, true, `${tier}: incomplete cube hides shadow`);
    assert.equal(r.incompleteLit, true, `${tier}: incomplete cube keeps lamp lit`);
    assert.equal(r.completedFullShadow, true, `${tier}: completed cube fades to 1`);
    assert.equal(r.reassignedSlot, true, `${tier}: camera move reassigns point-shadow slot`);
    assert.equal(r.activeMapsAfterMove, spec.shadowedPointLights);
    assert.equal(r.leakedTextures, 0, `${tier}: zero leaked GPU textures after disposal`);
  }
  console.log('csmstream: pure budgets/variants + real WebGL2 multi-tier shadows & post verified');
};

registerTest(runAll());

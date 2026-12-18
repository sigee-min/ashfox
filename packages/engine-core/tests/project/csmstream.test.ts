import assert from 'node:assert/strict';
import path from 'node:path';
import * as THREE from 'three';
import {
  LOOK_QUALITY_TIERS,
  type LookQualityTier,
} from '../../../../packages/library/sdk/spec/look';
import { createAshfoxRuntime } from '../../../../packages/library/sdk/three/adapters/v185';
import type { AshfoxWorldManifest } from '../../../../packages/library/sdk/three/core/worldTypes';
import { runBrowserModule } from '../support/chromeHarness';
import { gameWireFixture } from '../support/gamewire';
import { registerTest } from '../support/pending';
import { NOON, baseAtmosphere, makeStreetLamps, testCamera } from '../support/worldatmo';
import { WORLD_WIRE_FIXTURE } from './worldwirefix';

const noon = { ...NOON };
const golden = { ...NOON, stage: 'golden_hour', sunElevationDeg: 16 };
const night = { ...NOON, stage: 'night', sunElevationDeg: -14 };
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
    nightLights: makeStreetLamps(40),
    urbanStageLighting: true,
    maxPointLights: 32,
  },
  atmosphere: baseAtmosphere({
    preset: 'golden_hour',
    sunElevationDeg: 16,
    sunKeyRgb: [1.08, 0.837, 0.449],
    groundBounceRgb: [138, 111, 79],
    exposureEv: -0.5,
  }),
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

  const tierResults: Record<string, {
    glErr: number;
    incompleteZeroShadow: boolean;
    incompleteLit: boolean;
    completedFullShadow: boolean;
    reassignedSlot: boolean;
    activeMapsAfterMove: number;
    leakedTextures: number;
  }> = {};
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
    const lighting = createWorldLighting(root, { ...arg.manifest.worldState!, defaultStage: 'night' }, { quality: tier });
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
      completedFullShadow = previouslyShadowed.every((l) => l.shadow.intensity === 1 && !l.shadow.needsUpdate);
      camera.position.z = 25;
      camera.lookAt(0, 0, 0);
      atmo.update(camera, 0.1);
      if (spec.shadowedPointLights > 0) reassignedSlot = previouslyShadowed.some((l) => !l.castShadow);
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

const assertSettlementTemplateLifecycle = async (): Promise<void> => {
  const flushMicrotasks = async (): Promise<void> => {
    for (let i = 0; i < 12; i += 1) await Promise.resolve();
  };
  const settlementManifest: AshfoxWorldManifest = {
    ...WORLD_WIRE_FIXTURE,
    id: 'settlement_lifecycle',
    size: 64,
    chunkSize: 64,
    chunksPerAxis: 1,
    horizonFile: 'horizon.glb',
    canopyFile: 'canopy.glb',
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
    settlements: [
      {
        name: 'outpost',
        placements: [
          { structure: 'house_a', position: [0, 0, 0], facingDeg: 0 },
          { structure: 'house_b', position: [8, 0, 0], facingDeg: 90 },
          { structure: 'tower', position: [16, 0, 0], facingDeg: 180 },
        ],
      },
    ],
  };

  type Deferred = { resolve: () => void; reject: (err: unknown) => void };
  const makeTrackedGltf = (url: string, disposals: Map<string, number>) => {
    const scene = new THREE.Group();
    const geometry = new THREE.BoxGeometry();
    geometry.addEventListener('dispose', () => {
      disposals.set(url, (disposals.get(url) ?? 0) + 1);
    });
    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
    mesh.name = url;
    if (url.startsWith('structures/')) {
      const interior = new THREE.Group();
      interior.name = 'interior';
      interior.userData.ashfoxRole = 'interior_props';
      interior.add(mesh);
      scene.add(interior);
    } else {
      scene.add(mesh);
    }
    return { scene, animations: [] } as never;
  };

  // 1. Abort with two deferred settlement templates pending; complete one after rejection.
  //    Run with and without an independent live consumer on the late template URL to prove no double release.
  for (const withLiveConsumer of [false, true]) {
    const label = `abort (liveConsumer=${withLiveConsumer})`;
    const disposals = new Map<string, number>();
    const deferred = new Map<string, Deferred>();
    const scene = new THREE.Scene();
    const runtime = createAshfoxRuntime({
      scene,
      manifest: gameWireFixture([
        { id: 'prop.shared_b', kind: 'model', model: 'structures/b.glb' },
      ]),
      loader: {
        loadAsync: async (url) => {
          if (url === 'structures/a.glb' || url === 'structures/b.glb') {
            await new Promise<void>((resolve, reject) => {
              deferred.set(url, { resolve, reject });
            });
          }
          return makeTrackedGltf(url, disposals);
        },
      },
    });
    const controller = new AbortController();
    try {
      const loadPromise = runtime.loadWorld(settlementManifest.id, {
        manifest: settlementManifest,
        structures: { house_a: 'structures/a.glb', house_b: 'structures/b.glb' },
        signal: controller.signal,
        streamSidecars: false,
      });
      await flushMicrotasks();
      assert.equal(deferred.has('structures/a.glb'), true, `${label}: A pending`);
      assert.equal(deferred.has('structures/b.glb'), true, `${label}: B pending`);

      const livePromise = withLiveConsumer
        ? runtime.spawnInstanced('prop.shared_b', 1, { parent: new THREE.Group() })
        : undefined;
      await flushMicrotasks();

      controller.abort();
      deferred.get('structures/a.glb')!.resolve();
      await assert.rejects(
        loadPromise,
        (err: unknown) => err instanceof Error && err.name === 'AbortError',
        `${label}: rejects promptly with AbortError before late B completes`,
      );
      assert.equal(scene.children.length, 0, `${label}: no world mounted on abort`);
      assert.equal(disposals.get('horizon.glb'), 1, `${label}: horizon released once`);
      assert.equal(disposals.get('canopy.glb'), 1, `${label}: canopy released once`);
      assert.equal(disposals.get('structures/a.glb'), 1, `${label}: A released once`);

      // Late completion of B after rollback must release + invalidate immediately without world registration.
      deferred.get('structures/b.glb')!.resolve();
      await flushMicrotasks();

      assert.equal(scene.children.length, 0, `${label}: late B did not register a world`);
      assert.equal(runtime.getStats().templates, 0, `${label}: all template entries invalidated`);
      if (livePromise) {
        const liveGroup = await livePromise;
        assert.equal(
          disposals.get('structures/b.glb') ?? 0,
          0,
          `${label}: live consumer still owns B (no double release)`,
        );
        liveGroup.dispose();
        await flushMicrotasks();
      }
      assert.equal(disposals.get('structures/b.glb'), 1, `${label}: B disposed exactly once`);
      runtime.dispose();
      await flushMicrotasks();
      assert.equal(disposals.get('structures/a.glb'), 1, `${label}: no double disposal on A`);
      assert.equal(disposals.get('structures/b.glb'), 1, `${label}: no double disposal on B`);
    } finally {
      runtime.dispose();
    }
  }

  // 2. Sibling failure: A rejects independently while B is pending; preserve original failure and clean up late B.
  {
    const disposals = new Map<string, number>();
    const deferred = new Map<string, Deferred>();
    const scene = new THREE.Scene();
    const runtime = createAshfoxRuntime({
      scene,
      loader: {
        loadAsync: async (url) => {
          if (url === 'structures/a.glb' || url === 'structures/b.glb') {
            await new Promise<void>((resolve, reject) => {
              deferred.set(url, { resolve, reject });
            });
          }
          return makeTrackedGltf(url, disposals);
        },
      },
    });
    const siblingFailure = new Error('structure A load failed');
    try {
      const loadPromise = runtime.loadWorld(settlementManifest.id, {
        manifest: settlementManifest,
        structures: { house_a: 'structures/a.glb', house_b: 'structures/b.glb' },
        streamSidecars: false,
      });
      await flushMicrotasks();
      assert.equal(deferred.has('structures/a.glb'), true, 'sibling: A pending');
      assert.equal(deferred.has('structures/b.glb'), true, 'sibling: B pending');

      deferred.get('structures/a.glb')!.reject(siblingFailure);
      await assert.rejects(
        loadPromise,
        (err: unknown) => err === siblingFailure,
        'sibling: preserves original rejection without waiting for B',
      );
      assert.equal(scene.children.length, 0, 'sibling: no world mounted');
      assert.equal(disposals.get('horizon.glb'), 1, 'sibling: horizon released once');
      assert.equal(disposals.get('canopy.glb'), 1, 'sibling: canopy released once');

      deferred.get('structures/b.glb')!.resolve();
      await flushMicrotasks();

      assert.equal(scene.children.length, 0, 'sibling: late B did not register a world');
      assert.equal(runtime.getStats().templates, 0, 'sibling: template cache empty after late B');
      assert.equal(disposals.get('structures/b.glb'), 1, 'sibling: late B released once');
      runtime.dispose();
      await flushMicrotasks();
      assert.equal(disposals.get('structures/b.glb'), 1, 'sibling: no double release on B');
    } finally {
      runtime.dispose();
    }
  }

  // 3. Successful load and disposal with shared URLs, horizon, and canopy.
  {
    const disposals = new Map<string, number>();
    const loadCounts = new Map<string, number>();
    const scene = new THREE.Scene();
    const runtime = createAshfoxRuntime({
      scene,
      loader: {
        loadAsync: async (url) => {
          loadCounts.set(url, (loadCounts.get(url) ?? 0) + 1);
          return makeTrackedGltf(url, disposals);
        },
      },
    });
    try {
      const world = await runtime.loadWorld(settlementManifest.id, {
        manifest: settlementManifest,
        structures: {
          house_a: 'structures/shared.glb',
          house_b: 'structures/shared.glb',
          tower: 'structures/tower.glb',
        },
        streamSidecars: false,
      });
      assert.equal(scene.children.length, 1, 'success: world mounted');
      const structuresGroup = world.root.getObjectByName('settlement_structures');
      assert.equal(structuresGroup?.children.length, 3, 'success: all 3 placements mounted');
      assert.equal(loadCounts.get('structures/shared.glb'), 1, 'success: shared URL loaded once');
      assert.equal(runtime.getStats().templates, 4, 'success: 4 unique templates cached');
      assert.equal(disposals.size, 0, 'success: no templates disposed while world is live');

      world.dispose();
      world.dispose();
      await flushMicrotasks();

      assert.equal(scene.children.length, 0, 'success: world unmounted on dispose');
      assert.equal(runtime.getStats().templates, 0, 'success: all templates invalidated');
      for (const url of [
        'horizon.glb',
        'canopy.glb',
        'structures/shared.glb',
        'structures/tower.glb',
      ]) {
        assert.equal(disposals.get(url), 1, `success: ${url} disposed exactly once`);
      }
    } finally {
      runtime.dispose();
    }
  }
};

const runAll = async (): Promise<void> => {
  await assertSettlementTemplateLifecycle();
  const cameraSpawn = testCamera(126.75, { preset: 'fixed_exposure', ev_compensation: 0.25 });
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
    assert.deepEqual(
      [
        r.glErr,
        r.incompleteZeroShadow,
        r.incompleteLit,
        r.completedFullShadow,
        r.reassignedSlot,
        r.activeMapsAfterMove,
        r.leakedTextures,
      ],
      [0, true, true, true, true, spec.shadowedPointLights, 0],
      tier,
    );
  }
  console.log('csmstream: pure budgets/variants + real WebGL2 multi-tier shadows & post verified');
};

registerTest(runAll());

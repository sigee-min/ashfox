import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { atmosphereFromLook } from '../../../library/sdk/spec/lookAtmosphere';
import { puddleTargetFor } from '../../../library/sdk/spec/wetness';
import {
  createAshfoxRuntime,
  reconcileSharedTexClones,
  texSamplerSig,
  type AshfoxWorldHandle,
  type AshfoxWorldNightLight,
  type AshfoxWorldStateMeta,
} from '../../../library/sdk/three/adapters/v185';
import { WORLD_WIRE_FIXTURE } from '../../../engine-core/tests/project/worldwirefix';
import { testWorldLook } from '../../../engine-core/tests/support/look';
import { resolveWorldObservationLook } from '../../src/observation/contract';
import { captureWorldState } from '../../src/captureStages';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const PARITY_LOOK = testWorldLook({ id: 'parity_world', look: 'golden_hour' } as never);

const TIME_STAGES = [
  {
    stage: 'noon',
    sunElevationDeg: 62,
    sunAzimuthDeg: 180,
    skyColor: '#6da5e8',
    horizonColor: '#c9dcf5',
    fogColor: '#b7cde8',
    fogDensity: 0.0022,
    ambientRgb: [0.58, 0.62, 0.7] as const,
  },
  {
    stage: 'night',
    sunElevationDeg: -16,
    sunAzimuthDeg: 315,
    skyColor: '#0e1428',
    horizonColor: '#262f59',
    fogColor: '#1d2547',
    fogDensity: 0.0034,
    ambientRgb: [0.26, 0.31, 0.5] as const,
  },
];

const WEATHER_PRESETS = [
  {
    preset: 'clear',
    climates: ['temperate'],
    fogMultiplier: 1,
    windSpeed: 1.4,
    precipIntensity: 0,
    precipKind: 'none' as const,
    precipPreset: '',
  },
  {
    preset: 'rain',
    climates: ['temperate'],
    fogMultiplier: 1.6,
    windSpeed: 4.8,
    precipIntensity: 0.8,
    precipKind: 'rain' as const,
    precipPreset: 'rain',
  },
];

const NIGHT_LIGHTS: readonly AshfoxWorldNightLight[] = [
  {
    id: 'street_0',
    sourceKind: 'prop',
    fixture: 'street_lamp',
    position: [12, 3.2, 8],
    color: '#ffd18c',
    intensity: 6,
    radius: 18,
  },
  {
    id: 'indoor_0',
    sourceKind: 'prop',
    fixture: 'interior',
    position: [0, 3.0, -2],
    color: '#ffc773',
    intensity: 5,
    radius: 14,
    enclosure: { min: [-6, 0, -6], max: [6, 8, 6] },
  },
];

const PARITY_WORLD_STATE: AshfoxWorldStateMeta = captureWorldState(
  {
    defaultStage: 'noon',
    timeStages: TIME_STAGES,
    weatherPresets: WEATHER_PRESETS,
    nightLights: [NIGHT_LIGHTS[0]!],
    interiorLights: [NIGHT_LIGHTS[1]!],
  },
  PARITY_LOOK,
);

const PARITY_MANIFEST = {
  ...WORLD_WIRE_FIXTURE,
  id: 'parity_world',
  size: 128,
  chunkSize: 64,
  chunksPerAxis: 2,
  horizonFile: 'world_horizon.glb',
  chunks: [
    {
      cx: 0,
      cz: 0,
      boundsMin: [-64, 0, -64] as const,
      boundsMax: [0, 24, 0] as const,
      heightMin: 0,
      heightMax: 24,
      boxColliders: [
        { kind: 'structure' as const, min: [-6, 0, -6] as const, max: [0, 8, 0] as const },
      ],
    },
    {
      cx: 1,
      cz: 0,
      boundsMin: [0, 0, -64] as const,
      boundsMax: [64, 24, 0] as const,
      heightMin: 0,
      heightMax: 24,
      boxColliders: [
        { kind: 'structure' as const, min: [0, 0, -6] as const, max: [6, 8, 0] as const },
      ],
    },
    {
      cx: 0,
      cz: 1,
      boundsMin: [-64, 0, 0] as const,
      boundsMax: [0, 24, 64] as const,
      heightMin: 0,
      heightMax: 24,
      boxColliders: [
        { kind: 'structure' as const, min: [-6, 0, 0] as const, max: [0, 8, 6] as const },
      ],
    },
    {
      cx: 1,
      cz: 1,
      boundsMin: [0, 0, 0] as const,
      boundsMax: [64, 24, 64] as const,
      heightMin: 0,
      heightMax: 24,
      boxColliders: [
        { kind: 'structure' as const, min: [0, 0, 0] as const, max: [6, 8, 6] as const },
      ],
    },
  ],
  settlements: [
    {
      placements: [
        {
          structure: 'lodge',
          position: [0, 0, 0] as const,
          facingDeg: 0,
        },
      ],
    },
  ],
  worldState: PARITY_WORLD_STATE,
};

const makeMockGltf = (url: string) => {
  const group = new THREE.Group();
  if (url.includes('horizon')) {
    const geom = new THREE.BufferGeometry();
    geom.setAttribute(
      'position',
      new THREE.Float32BufferAttribute(
        [-50, 0, -50, -10, 0, -50, -10, 0, -10, 10, 0, -50, 50, 0, -50, 50, 0, -10],
        3,
      ),
    );
    geom.setIndex([0, 1, 2, 3, 4, 5]);
    group.add(new THREE.Mesh(geom, new THREE.MeshStandardMaterial()));
  } else if (url.includes('lodge')) {
    const interior = new THREE.Group();
    interior.name = 'lodge_interior';
    interior.userData.ashfoxRole = 'interior_props';
    interior.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial()));
    group.add(interior);
  } else {
    group.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial()));
  }
  return { scene: group, animations: [] } as never;
};

const countNamed = (root: THREE.Object3D, match: (obj: THREE.Object3D) => boolean): number => {
  let total = 0;
  root.traverse((obj) => {
    if (match(obj)) total += 1;
  });
  return total;
};

const assertSingleWorldAndWeather = (scene: THREE.Scene, label: string): void => {
  const worlds = scene.children.filter((child) => child.name.startsWith('world_'));
  assert.equal(worlds.length, 1, `${label}: expected exactly one active world root`);
  const weatherGroups = countNamed(scene, (obj) => obj.name === 'ashfoxWorldWeather');
  assert.equal(weatherGroups, 1, `${label}: expected exactly one canonical weather system`);
  const legacyRain = countNamed(
    scene,
    (obj) => obj.name === 'ashfoxWorldRain' || obj instanceof THREE.LineSegments,
  );
  assert.equal(legacyRain, 0, `${label}: zero CPU LineSegments rain allowed`);
};

const makeCamera = (x: number, y: number, z: number): THREE.PerspectiveCamera => {
  const camera = new THREE.PerspectiveCamera(60, 1.6, 0.25, 256);
  camera.position.set(x, y, z);
  camera.lookAt(x, y, z - 10);
  camera.updateMatrixWorld(true);
  return camera;
};

const snapshotWorldView = (
  scene: THREE.Scene,
  world: AshfoxWorldHandle,
  camera: THREE.PerspectiveCamera,
) => {
  const weather = world.weather;
  assert.ok(weather, 'canonical world exposes weather controller');
  const stats = weather.getStats();
  const fogDensity = scene.fog instanceof THREE.FogExp2 ? scene.fog.density : 0;
  const pointLights = countNamed(
    scene,
    (obj) => obj instanceof THREE.PointLight && obj.intensity > 0,
  );
  return {
    activeWeather: world.activeWeather,
    activeStage: world.activeTimeStage,
    weatherKind: stats.kind,
    visibleParticles: stats.visibleParticles,
    drawCalls: stats.drawCalls,
    wetness: world.getWetness(),
    fogDensity: Number(fogDensity.toFixed(6)),
    outdoorExposure: world.queryWetExposureAt(20, 2, 20),
    indoorExposure: world.queryWetExposureAt(0, 2, 0),
    outdoorOccluded: weather.isOccludedAt(20, 2, 20),
    indoorOccluded: weather.isOccludedAt(0, 2, 0),
    activePointLights: pointLights,
  };
};

const loadParityView = async (mode: 'sdk' | 'cli' | 'site') => {
  const scene = new THREE.Scene();
  const runtime = createAshfoxRuntime({
    scene,
    quality: 'high',
    loader: { loadAsync: async (url) => makeMockGltf(url) },
  });
  const world = await runtime.loadWorld('parity_world', {
    manifest: PARITY_MANIFEST as never,
    structures: { lodge: 'structures/lodge.glb' },
    streamSidecars: false,
    enableAtmosphere: false,
    enablePost: false,
  });
  await Promise.all(world.manifest.chunks.map((c) => world.loadChunk(c.cx, c.cz)));
  if (mode === 'cli') {
    const meta = world.root.userData.worldMeta as Record<string, unknown>;
    world.root.userData.worldMeta = {
      ...meta,
      atmosphere: atmosphereFromLook(PARITY_LOOK),
      worldState: captureWorldState(PARITY_WORLD_STATE, PARITY_LOOK),
    };
  }
  return { scene, runtime, world };
};

const applyViewCondition = (
  world: AshfoxWorldHandle,
  stage: 'noon' | 'night',
  weather: 'clear' | 'rain',
  camera: THREE.PerspectiveCamera,
  live = false,
): void => {
  world.setTimeStage(stage);
  world.setWeather(weather);
  const look = resolveWorldObservationLook({
    weather,
    wetness: weather === 'rain' ? 0.85 : 0,
    rain: weather === 'rain' ? 0.8 : 0,
  });
  world.setWetness({
    surfaceWetness: look.wetness,
    rainIntensity: look.rain,
    puddleCoverage: puddleTargetFor(look.wetness),
  });
  if (live) world.update(1, camera);
  else world.updateStill(camera, 1);
};

const testCliSiteSdkParity = async (): Promise<void> => {
  const views = {
    sdk: await loadParityView('sdk'),
    cli: await loadParityView('cli'),
    site: await loadParityView('site'),
  };
  try {
    const outdoorCam = makeCamera(20, 2, 20);
    const indoorCam = makeCamera(0, 2, 0);

    // 1. Fixed-time rain outdoors (still capture path across CLI, site, and SDK).
    const rainOutdoor = Object.fromEntries(
      (['sdk', 'cli', 'site'] as const).map((mode) => {
        const { scene, world } = views[mode];
        applyViewCondition(world, 'noon', 'rain', outdoorCam, false);
        assertSingleWorldAndWeather(scene, `${mode}-rain-outdoor`);
        return [mode, snapshotWorldView(scene, world, outdoorCam)];
      }),
    );
    assert.equal(rainOutdoor.sdk!.weatherKind, 'rain');
    assert.ok(rainOutdoor.sdk!.visibleParticles > 0, 'outdoor rain emits GPU particles');
    assert.ok(rainOutdoor.sdk!.drawCalls > 0, 'outdoor rain issues draw calls');
    assert.deepEqual(rainOutdoor.cli, rainOutdoor.sdk, 'CLI and SDK match for outdoor rain');
    assert.deepEqual(rainOutdoor.site, rainOutdoor.sdk, 'site and SDK match for outdoor rain');

    // Interactive site viewer (`world.update`) matches SDK `world.update` identically.
    applyViewCondition(views.sdk.world, 'noon', 'rain', outdoorCam, true);
    applyViewCondition(views.site.world, 'noon', 'rain', outdoorCam, true);
    assert.deepEqual(
      snapshotWorldView(views.site.scene, views.site.world, outdoorCam),
      snapshotWorldView(views.sdk.scene, views.sdk.world, outdoorCam),
      'interactive site viewer and SDK match for live rain tick',
    );

    // 2. Covered surfaces / indoor shelter.
    const rainIndoor = Object.fromEntries(
      (['sdk', 'cli', 'site'] as const).map((mode) => {
        const { scene, world } = views[mode];
        applyViewCondition(world, 'noon', 'rain', indoorCam, false);
        assertSingleWorldAndWeather(scene, `${mode}-rain-indoor`);
        return [mode, snapshotWorldView(scene, world, indoorCam)];
      }),
    );
    assert.equal(rainIndoor.sdk!.indoorExposure, 0, 'covered surface has zero wet exposure');
    assert.equal(rainIndoor.sdk!.outdoorExposure, 1, 'open surface has full wet exposure');
    assert.equal(rainIndoor.sdk!.indoorOccluded, true, 'covered point is occluded from GPU rain');
    assert.equal(rainIndoor.sdk!.outdoorOccluded, false, 'open point is exposed to GPU rain');
    assert.ok(
      rainIndoor.sdk!.fogDensity < rainOutdoor.sdk!.fogDensity,
      'indoor shelter suppresses weather fog multiplier',
    );
    assert.deepEqual(rainIndoor.cli, rainIndoor.sdk, 'CLI and SDK match under indoor shelter');
    assert.deepEqual(rainIndoor.site, rainIndoor.sdk, 'site and SDK match under indoor shelter');

    // 3. Dry weather.
    const dryOutdoor = Object.fromEntries(
      (['sdk', 'cli', 'site'] as const).map((mode) => {
        const { scene, world } = views[mode];
        applyViewCondition(world, 'noon', 'clear', outdoorCam, false);
        return [mode, snapshotWorldView(scene, world, outdoorCam)];
      }),
    );
    assert.equal(dryOutdoor.sdk!.visibleParticles, 0, 'dry weather emits zero rain particles');
    assert.equal(dryOutdoor.sdk!.drawCalls, 0, 'dry weather issues zero rain draw calls');
    assert.equal(
      dryOutdoor.sdk!.fogDensity,
      rainIndoor.sdk!.fogDensity,
      'sheltered rain fog density equals dry fog density',
    );
    assert.deepEqual(dryOutdoor.cli, dryOutdoor.sdk, 'CLI and SDK match for dry weather');
    assert.deepEqual(dryOutdoor.site, dryOutdoor.sdk, 'site and SDK match for dry weather');

    // 4. Mounted lighting & settlement interior props culling.
    const nightIndoor = Object.fromEntries(
      (['sdk', 'cli', 'site'] as const).map((mode) => {
        const { scene, world } = views[mode];
        applyViewCondition(world, 'night', 'clear', indoorCam, false);
        const container = world.root.getObjectByName('settlement_structures');
        const interior = container?.getObjectByName('lodge_interior');
        assert.ok(container && interior, `${mode}: settlement interior mounted`);
        assert.equal(interior.visible, true, `${mode}: interior visible nearby`);
        return [mode, snapshotWorldView(scene, world, indoorCam)];
      }),
    );
    assert.ok(nightIndoor.sdk!.activePointLights > 0, 'night activates mounted lights');
    assert.deepEqual(nightIndoor.cli, nightIndoor.sdk, 'CLI and SDK match for mounted lighting');
    assert.deepEqual(nightIndoor.site, nightIndoor.sdk, 'site and SDK match for mounted lighting');

    const farCam = makeCamera(90, 2, 90);
    for (const mode of ['sdk', 'cli', 'site'] as const) {
      applyViewCondition(views[mode].world, 'night', 'clear', farCam, false);
      const interior = views[mode].world.root.getObjectByName('lodge_interior');
      assert.equal(interior?.visible, false, `${mode}: interior culled beyond 64m`);
    }
  } finally {
    // 7. Repeated disposal is idempotent across every view.
    for (const mode of ['sdk', 'cli', 'site'] as const) {
      const { scene, runtime, world } = views[mode];
      world.dispose();
      world.dispose();
      assert.equal(
        scene.children.filter((c) => c.name.startsWith('world_')).length,
        0,
        `${mode}: world removed on dispose`,
      );
      assert.equal(
        countNamed(scene, (obj) => obj.name === 'ashfoxWorldWeather'),
        0,
        `${mode}: weather system removed on dispose`,
      );
      runtime.dispose();
      runtime.dispose();
    }
  }
};

const testBoundaryStreamingAndCancellation = async (): Promise<void> => {
  // 5. Streaming at a chunk boundary (loading, unloading, backoff).
  const scene = new THREE.Scene();
  let nowMs = 0;
  let failChunk10 = true;
  const runtime = createAshfoxRuntime({
    scene,
    loader: {
      loadAsync: async (url) => {
        if (failChunk10 && url.includes('c_1_0.glb')) throw new Error('transient network failure');
        return makeMockGltf(url);
      },
    },
  });
  try {
    const world = await runtime.loadWorld('boundary_world', {
      manifest: PARITY_MANIFEST as never,
      streamSidecars: false,
      enableAtmosphere: false,
      enablePost: false,
      now: () => nowMs,
    });
    // West of x=0 boundary: loads c_0_0 and c_0_1; c_1_0 is out of radius 20m.
    await world.streamAround([-32, 2, -32], 20);
    assert.deepEqual(
      world
        .getLoadedChunks()
        .map((c) => `${c.cx}_${c.cz}`)
        .sort(),
      ['0_0'],
    );
    // Straddle x=0 boundary: c_1_0 fails transiently and backs off; c_0_0 stays loaded.
    await world.streamAround([0, 2, -32], 20);
    assert.deepEqual(
      world
        .getLoadedChunks()
        .map((c) => `${c.cx}_${c.cz}`)
        .sort(),
      ['0_0'],
    );
    // Advance clock past 1s backoff and recover c_1_0; crossing far east unloads c_0_0.
    failChunk10 = false;
    nowMs = 1500;
    await world.streamAround([56, 2, -32], 20);
    assert.deepEqual(
      world
        .getLoadedChunks()
        .map((c) => `${c.cx}_${c.cz}`)
        .sort(),
      ['1_0'],
    );
    world.dispose();
  } finally {
    runtime.dispose();
  }

  // 6. Cancellation aborts mid-load with zero leaked world roots or weather systems.
  const cancelScene = new THREE.Scene();
  const controller = new AbortController();
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const cancelRuntime = createAshfoxRuntime({
    scene: cancelScene,
    loader: {
      loadAsync: async (url) => {
        await gate;
        return makeMockGltf(url);
      },
    },
  });
  try {
    const pending = cancelRuntime.loadWorld('cancelled_world', {
      manifest: PARITY_MANIFEST as never,
      signal: controller.signal,
      streamSidecars: false,
      enableAtmosphere: false,
      enablePost: false,
    });
    controller.abort();
    releaseGate();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(cancelScene.children.length, 0, 'cancelled load leaves empty scene');
    assert.equal(
      countNamed(cancelScene, (obj) => obj.name === 'ashfoxWorldWeather'),
      0,
      'cancelled load leaves zero weather systems',
    );
  } finally {
    cancelRuntime.dispose();
  }
};

const testSharedTextureSamplerIsolation = (): void => {
  // Regression test: terrain_base (linear + KHR_texture_transform) and terrain_cutout
  // (nearest/mipmap, identity UV) share one THREE.Source and must never overwrite each other.
  const sharedSource = new THREE.Source({ width: 1024, height: 1024 });
  const terrainBase = new THREE.Texture();
  terrainBase.source = sharedSource;
  terrainBase.magFilter = THREE.LinearFilter;
  terrainBase.minFilter = THREE.LinearFilter;
  const terrainCutout = new THREE.Texture();
  terrainCutout.source = sharedSource;
  terrainCutout.magFilter = THREE.NearestFilter;
  terrainCutout.minFilter = THREE.LinearMipmapNearestFilter;

  const terrainTransformClone = terrainBase.clone();
  terrainTransformClone.source = sharedSource;
  terrainTransformClone.repeat.set(0.0625, 0.0625);

  const root = new THREE.Group();
  root.add(
    new THREE.Mesh(
      new THREE.PlaneGeometry(),
      new THREE.MeshStandardMaterial({
        name: 'world_voxel_terrain_pbr',
        map: terrainTransformClone,
      }),
    ),
    new THREE.Mesh(
      new THREE.PlaneGeometry(),
      new THREE.MeshStandardMaterial({ name: 'world_scatter', map: terrainBase }),
    ),
    new THREE.Mesh(
      new THREE.PlaneGeometry(),
      new THREE.MeshStandardMaterial({ name: 'world_leaf_block', map: terrainCutout }),
    ),
  );

  const keyOf = new WeakMap<THREE.Texture, string>([
    [terrainBase, 'terrain_base'],
    [terrainCutout, 'terrain_cutout'],
  ]);
  const bucket = new Map<string, THREE.Texture>([
    [texSamplerSig(terrainBase), terrainBase],
    [texSamplerSig(terrainCutout), terrainCutout],
  ]);
  const bySource = new WeakMap<THREE.Source<unknown>, Map<string, THREE.Texture>>([
    [sharedSource, bucket],
  ]);
  const txSig = new WeakMap<THREE.Texture, string>();

  reconcileSharedTexClones(root, { keyOf, bySource, txSig });
  assert.deepEqual(terrainCutout.repeat.toArray(), [1, 1], 'cutout leaf texture keeps 1x1 UVs');
  assert.deepEqual(terrainBase.repeat.toArray(), [1, 1], 'direct scatter texture keeps 1x1 UVs');
  assert.deepEqual(
    terrainTransformClone.repeat.toArray(),
    [0.0625, 0.0625],
    'transformed terrain clone retains its tile repeat',
  );

  // Regression test: glTF loads shared textures with NoColorSpace before assignTexture clones
  // KHR_texture_transform slots and sets SRGBColorSpace. An unused shared base must adopt both
  // the transform and SRGBColorSpace, while rejecting later clones with a conflicting colorSpace.
  const atlasSource = new THREE.Source({ width: 512, height: 512 });
  const sharedAtlas = new THREE.Texture();
  sharedAtlas.source = atlasSource;
  sharedAtlas.magFilter = THREE.LinearFilter;
  sharedAtlas.minFilter = THREE.LinearFilter;
  sharedAtlas.colorSpace = THREE.NoColorSpace;

  const srgbClone = sharedAtlas.clone();
  srgbClone.source = atlasSource;
  srgbClone.repeat.set(0.25, 0.25);
  srgbClone.colorSpace = THREE.SRGBColorSpace;

  const linearClone = sharedAtlas.clone();
  linearClone.source = atlasSource;
  linearClone.repeat.set(0.25, 0.25);
  linearClone.colorSpace = THREE.NoColorSpace;

  const srgbMat = new THREE.MeshStandardMaterial({ name: 'world_terrain_srgb', map: srgbClone });
  const linearMat = new THREE.MeshStandardMaterial({
    name: 'world_terrain_linear',
    aoMap: linearClone,
  });
  const atlasRoot = new THREE.Group();
  atlasRoot.add(
    new THREE.Mesh(new THREE.PlaneGeometry(), srgbMat),
    new THREE.Mesh(new THREE.PlaneGeometry(), linearMat),
  );

  const atlasKeyOf = new WeakMap<THREE.Texture, string>([[sharedAtlas, 'atlas_base']]);
  const atlasBySource = new WeakMap<THREE.Source<unknown>, Map<string, THREE.Texture>>([
    [atlasSource, new Map([[texSamplerSig(sharedAtlas), sharedAtlas]])],
  ]);
  const atlasTxSig = new WeakMap<THREE.Texture, string>();

  reconcileSharedTexClones(atlasRoot, {
    keyOf: atlasKeyOf,
    bySource: atlasBySource,
    txSig: atlasTxSig,
  });
  assert.equal(srgbMat.map, sharedAtlas, 'sRGB transform clone reconciles to shared atlas');
  assert.equal(sharedAtlas.colorSpace, THREE.SRGBColorSpace, 'shared atlas adopts SRGBColorSpace');
  assert.deepEqual(sharedAtlas.repeat.toArray(), [0.25, 0.25], 'shared atlas adopts UV repeat');
  assert.equal(
    linearMat.aoMap,
    linearClone,
    'conflicting NoColorSpace clone is not merged into sRGB shared atlas',
  );
};

const testCanonicalWiringHardCut = (): void => {
  const consumers = [
    'packages/render-core/src/worldRender.ts',
    'scripts/landing/viewer.js',
    'scripts/landing/viewer/backdrop.js',
    'scripts/landing/viewer/thumbs.js',
    'scripts/landing/viewer/scene.js',
  ];
  const forbidden =
    /\b(?:rainShelter|createRainStreaks|WorldSceneScope|loadWorldFromManifestUrl|ObservationStage|placeSettlementStructures|mountedLights|chunkBackoff|chunkGrid)\b/;
  for (const rel of consumers) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.doesNotMatch(src, forbidden, `${rel} must not reference deleted parallel world runtime`);
  }
  const deletedFiles = [
    'packages/render-core/src/worldLook.ts',
    'packages/render-core/src/worldLoader.ts',
    'packages/render-core/src/worldSettle.ts',
    'packages/render-core/src/mountedLights.ts',
    'packages/render-core/src/chunkGrid.ts',
    'packages/render-core/src/chunkBackoff.ts',
    'packages/render-core/src/worldSceneScope.ts',
    'packages/render-core/src/worldBins.ts',
    'packages/render-core/src/worldProgress.ts',
  ];
  for (const rel of deletedFiles) {
    assert.equal(fs.existsSync(path.join(REPO_ROOT, rel)), false, `${rel} must be deleted`);
  }
};

const run = async (): Promise<void> => {
  await testCliSiteSdkParity();
  await testBoundaryStreamingAndCancellation();
  testSharedTextureSamplerIsolation();
  testCanonicalWiringHardCut();
  console.log('render-core CLI/site/SDK world parity tests ok');
};

void run();

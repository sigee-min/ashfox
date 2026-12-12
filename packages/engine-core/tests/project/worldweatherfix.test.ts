import assert from 'node:assert/strict';
import * as THREE from 'three';
import type {
  WorldAmbientPreset,
  WorldAmbientPresetMap,
} from '../../../../packages/library/sdk/spec/ambient';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import { WetnessController } from '../../../../packages/library/sdk/spec/wetness';
import type { WorldAmbientEmitter } from '../../../../packages/library/sdk/spec/worldManifest';
import {
  WeatherOcclusionMap,
  createAshfoxRuntime,
  createWorldParticleBudget,
  createWorldParticlesController,
  createWorldWeatherController,
  type AshfoxWorldManifest,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { THREE_V185_SHADERS } from '../../../../packages/library/sdk/three/adapters/v185/shaderAdapter';
import { WORLD_WEATHER_PRESETS } from '../../src/compiler/world/weather';

const BASE_PRESET: WorldAmbientPreset = {
  spawnRate: 20,
  lifetime: 2,
  sizeStart: 0.14,
  sizeEnd: 0.1,
  colorStart: '#ffffff',
  colorEnd: '#cccccc',
  alphaStart: 0.8,
  alphaEnd: 0,
  blend: 'alpha',
  buoyancy: -0.2,
  drag: 0.5,
  windCoupling: 0.4,
  curlStrength: 0.2,
  lit: true,
  emissiveGain: 0,
  softFade: 0.2,
  sprite: 'cross_card',
};

const TEST_PRESETS: WorldAmbientPresetMap = {
  leaf_fall: BASE_PRESET,
  firefly: { ...BASE_PRESET, blend: 'additive', sprite: 'puff', buoyancy: 0.1, lit: false },
  rain: { ...BASE_PRESET, sprite: 'shard', buoyancy: -14, lifetime: 0.7 },
  snow: { ...BASE_PRESET, sprite: 'puff', buoyancy: -1.4, lifetime: 4 },
  splash: { ...BASE_PRESET, sprite: 'puff', buoyancy: -8, lifetime: 0.35 },
};

const NOON_STAGE = {
  stage: 'noon',
  sunElevationDeg: 55,
  sunAzimuthDeg: 180,
  skyColor: '#4c88d4',
  horizonColor: '#c4def5',
  fogColor: '#cfe4f7',
  fogDensity: 0.001,
  ambientRgb: [0.9, 0.92, 0.96],
};

const makeMockRuntime = (scene: THREE.Scene) =>
  createAshfoxRuntime({
    scene,
    loader: {
      loadAsync: async () => {
        const group = new THREE.Group();
        const mesh = new THREE.Mesh(
          new THREE.BoxGeometry(1, 1, 1),
          new THREE.MeshStandardMaterial({ name: 'world_terrain' }),
        );
        mesh.position.set(16, 0, 16);
        group.add(mesh);
        return { scene: group, animations: [] };
      },
    } as never,
  });

const makeBaseManifest = (overrides?: Record<string, unknown>): AshfoxWorldManifest =>
  ({
    schemaVersion: 2,
    id: 'weather_fix_test',
    size: 64,
    chunkSize: 32,
    chunksPerAxis: 2,
    heightMin: 0,
    heightMax: 16,
    seaLevel: 1,
    horizonFile: 'world_horizon.glb',
    heightBin: {
      layout: 'column_top_u16',
      samplesPerAxis: 32,
      spacing: 1,
      decodeMin: 0,
      decodeMax: 16,
    },
    worldState: {
      defaultStage: 'noon',
      timeStages: [NOON_STAGE],
      weatherPresets: Object.values(WORLD_WEATHER_PRESETS),
      nightLights: [],
    },
    chunks: [
      {
        cx: 1,
        cz: 1,
        boundsMin: [0, 0, 0],
        boundsMax: [32, 16, 32],
        heightMin: 0,
        heightMax: 16,
        boxColliders: [
          { min: [4, 7, 4], max: [12, 8, 12], kind: 'structure' },
          { min: [16, 5, 4], max: [24, 6, 12], kind: 'bridge' },
        ],
      },
    ],
    ...overrides,
  }) as unknown as AshfoxWorldManifest;

const decodePackedTexel = (
  tex: THREE.DataTexture,
  originX: number,
  originZ: number,
  spanM: number,
  heightRange: readonly [number, number],
  wx: number,
  wz: number,
): { readonly valid: boolean; readonly height: number } => {
  const res = tex.image.width as number;
  const cell = spanM / res;
  const gx = Math.floor((wx - originX) / cell);
  const gz = Math.floor((wz - originZ) / cell);
  const data = tex.image.data as Uint8Array;
  const base = (gz * res + gx) * 4;
  if (data[base + 3]! < 128) return { valid: false, height: -Infinity };
  const normH = (data[base]! * 256 + data[base + 1]!) / 65535;
  return { valid: true, height: heightRange[0] + normH * heightRange[1] };
};

// 1. Rain streak quad winding must be front-facing (CCW in NDC) under FrontSide culling.
const testRainStreakFrontFacing = (): void => {
  const crossMatch = /vec3\s+side\s*=\s*cross\(\s*(\w+)\s*,\s*(\w+)\s*\)\s*;/.exec(
    THREE_V185_SHADERS.worldWeatherVert,
  );
  assert.ok(crossMatch, 'rain streak shader computes side via cross product');
  const [, lhsName, rhsName] = crossMatch;
  const parent = new THREE.Group();
  const wetness = new WetnessController();
  wetness.setWetness({ rainIntensity: 1 });
  const weather = createWorldWeatherController(parent, { wetness, quality: 'high' });
  const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 200);
  camera.position.set(0, 2, 0);
  camera.lookAt(0, 2, -10);
  camera.updateMatrixWorld(true);
  weather.update(0.016, 'noon', { x: 0, z: 0 }, camera);

  const mesh = weather.group.getObjectByName('ashfoxWorldWeather_precip') as THREE.Mesh;
  assert.equal((mesh.material as THREE.ShaderMaterial).side, THREE.FrontSide);
  const posAttr = mesh.geometry.getAttribute('position') as THREE.BufferAttribute;
  const index = mesh.geometry.getIndex()!;
  assert.ok(index.count >= 6);

  const cases: Array<
    readonly [
      string,
      [number, number, number],
      [number, number, number],
      [number, number, number],
      [number, number, number],
    ]
  > = [
    ['level -Z vertical rain', [0, 2, 0], [0, 2, -10], [0, 2, -6], [0, -14, 0]],
    ['level +X wind-slanted rain', [0, 2, 0], [10, 2, 0], [6, 2.5, 0.5], [4, -14, 2]],
    ['pitched down 35 deg', [0, 6, 0], [0, 0, -8], [1, 3, -5], [-2, -14, 1]],
  ];
  for (const [label, cp, la, ctr, velArr] of cases) {
    const camPos = new THREE.Vector3(...cp);
    const center = new THREE.Vector3(...ctr);
    camera.position.copy(camPos);
    camera.lookAt(...la);
    camera.updateMatrixWorld(true);
    const vm = camera.matrixWorldInverse.elements;
    const camRight = new THREE.Vector3(vm[0], vm[4], vm[8]);
    const camUp = new THREE.Vector3(vm[1], vm[5], vm[9]);
    const streakDir = new THREE.Vector3(...velArr).negate().normalize();
    const viewDir = camPos.clone().sub(center).normalize();
    const vectors: Record<string, THREE.Vector3> = { streakDir, viewDir };
    const side = vectors[lhsName!]!.clone().cross(vectors[rhsName!]!);
    const sideLen = side.length();
    const axisX = sideLen > 0.001 ? side.divideScalar(sideLen) : camRight;
    const axisY = sideLen > 0.001 ? streakDir : camUp;
    const mvp = new THREE.Matrix4().multiplyMatrices(
      camera.projectionMatrix,
      camera.matrixWorldInverse,
    );
    const verts: THREE.Vector3[] = [];
    for (let i = 0; i < posAttr.count; i += 1) {
      verts.push(
        center
          .clone()
          .addScaledVector(axisX, posAttr.getX(i) * 0.02)
          .addScaledVector(axisY, posAttr.getY(i) * 0.55)
          .applyMatrix4(mvp),
      );
    }
    for (let t = 0; t < index.count; t += 3) {
      const a = verts[index.getX(t)]!;
      const b = verts[index.getX(t + 1)]!;
      const c = verts[index.getX(t + 2)]!;
      const area = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
      assert.ok(area > 0, `${label} tri ${t / 3} must be CCW front-facing (${area})`);
    }
  }
  weather.dispose();
};

// 2. Roofs and bridges above manifest terrain heightMax must stay packed and occluded on the GPU.
const testRoofsAboveTerrainMax = async (): Promise<void> => {
  const occ = new WeatherOcclusionMap({
    resolution: 64,
    spanM: 32,
    heightRange: [0, 16],
    queryHeight: (x, z) => (x >= 4 && x <= 12 && z >= 4 && z <= 12 ? 28 : 2),
  });
  occ.update(10, 10);
  const packed = decodePackedTexel(
    occ.getTexture()!,
    occ.getOriginX(),
    occ.getOriginZ(),
    occ.getSpanM(),
    occ.getHeightRange(),
    8,
    8,
  );
  assert.equal(packed.valid, true);
  assert.ok(Math.abs(packed.height - 28) < 0.02, `packed roof height = ${packed.height}`);
  assert.equal(occ.isOccludedAt(8, 24, 8), true);
  assert.equal(occ.isOccludedAt(8, 29, 8), false);
  occ.dispose();

  const scene = new THREE.Scene();
  const runtime = makeMockRuntime(scene);
  const manifest = makeBaseManifest({
    chunks: [
      {
        cx: 1,
        cz: 1,
        boundsMin: [0, 0, 0],
        boundsMax: [32, 16, 32],
        heightMin: 0,
        heightMax: 16,
        boxColliders: [
          { min: [4, 24, 4], max: [12, 28, 12], kind: 'structure' },
          { min: [16, 18, 4], max: [24, 22, 12], kind: 'bridge' },
        ],
      },
    ],
  });
  const world = await runtime.loadWorld('high_roof_world', { manifest, streamSidecars: false });
  await world.loadChunk(1, 1);
  world.setWeather('rain');
  const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 200);
  camera.position.set(14, 20, 10);
  world.update(10, camera);

  const precip = world.weather!.group.getObjectByName('ashfoxWorldWeather_precip') as THREE.Mesh;
  const uniforms = (precip.material as THREE.ShaderMaterial).uniforms;
  const occRange = uniforms.uOcclusionRange!.value as THREE.Vector2;
  const occTex = uniforms.uOcclusionMap!.value as THREE.DataTexture;
  const occBounds = uniforms.uOcclusionBounds!.value as THREE.Vector4;
  assert.ok(occRange.x + occRange.y >= 28, 'uOcclusionRange covers roof above terrain max');
  const range: [number, number] = [occRange.x, occRange.y];
  const roof = decodePackedTexel(occTex, occBounds.x, occBounds.y, 1 / occBounds.z, range, 8, 8);
  const bridge = decodePackedTexel(occTex, occBounds.x, occBounds.y, 1 / occBounds.z, range, 20, 8);
  assert.ok(Math.abs(roof.height - 28) < 0.02, 'world GPU texture preserves roof at 28m');
  assert.ok(Math.abs(bridge.height - 22) < 0.02, 'world GPU texture preserves bridge at 22m');
  assert.equal(world.weather!.isOccludedAt(8, 24, 8), true);
  assert.equal(world.weather!.isOccludedAt(20, 20, 8), true);
  world.dispose();
};

// 3. Explicit precipIntensity 0 stays silent for every precipKind; omitted legacy falls back to 1.
const testExplicitZeroAndLegacyOmitted = async (): Promise<void> => {
  const scene = new THREE.Scene();
  const runtime = makeMockRuntime(scene);
  const manifest = makeBaseManifest({
    worldState: {
      defaultStage: 'noon',
      timeStages: [NOON_STAGE],
      weatherPresets: [
        {
          preset: 'clear',
          climates: ['temperate'],
          fogMultiplier: 1,
          windSpeed: 1,
          precipIntensity: 0,
          precipKind: 'none',
        },
        {
          preset: 'dry_rain',
          climates: ['temperate'],
          fogMultiplier: 1.2,
          windSpeed: 3,
          precipIntensity: 0,
          precipKind: 'rain',
        },
        {
          preset: 'dry_snow',
          climates: ['tundra'],
          fogMultiplier: 1.2,
          windSpeed: 2,
          precipIntensity: 0,
          precipKind: 'snow',
        },
        { preset: 'rain', climates: ['temperate'], fogMultiplier: 1.6, windSpeed: 4 },
        { preset: 'snowstorm', climates: ['tundra'], fogMultiplier: 1.8, windSpeed: 5 },
      ],
      nightLights: [],
    },
  });
  const world = await runtime.loadWorld('zero_precip', { manifest, streamSidecars: false });
  const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 200);
  camera.position.set(14, 4, 14);
  for (const preset of ['clear', 'dry_rain', 'dry_snow'] as const) {
    world.setWeather(preset);
    world.update(20, camera);
    const s = world.weather!.getStats();
    assert.equal(s.drawCalls, 0, `${preset} with precipIntensity 0 draws nothing`);
    assert.equal(s.occlusionAllocated, false, `${preset} does not allocate occlusion`);
  }
  world.setWeather('rain');
  world.update(20, camera);
  assert.ok(world.weather!.getStats().intensity > 0.9);
  assert.equal(world.weather!.getStats().kind, 'rain');
  world.setWeather('snowstorm');
  world.update(25, camera);
  assert.ok(world.weather!.getStats().intensity > 0.9);
  assert.equal(world.weather!.getStats().kind, 'snow');
  world.dispose();
};

// 4. Camera rig world position and translated loadWorld({ parent }) stay aligned with occlusion map.
const testCameraRigAndTranslatedWorldRoot = async (): Promise<void> => {
  const scene = new THREE.Scene();
  const worldParent = new THREE.Group();
  worldParent.position.set(100, 10, -50);
  scene.add(worldParent);
  const runtime = makeMockRuntime(scene);
  const world = await runtime.loadWorld('shifted_world', {
    manifest: makeBaseManifest(),
    parent: worldParent,
    streamSidecars: false,
  });
  await world.loadChunk(1, 1);
  world.setWeather('rain');

  const rig = new THREE.Group();
  rig.position.set(110, 12, -40);
  const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 200);
  camera.position.set(4, 1, 4); // world (114, 13, -36) -> manifest local (14, 3, 14)
  rig.add(camera);
  scene.add(rig);

  world.update(10, camera);
  const precip = world.weather!.group.getObjectByName('ashfoxWorldWeather_precip') as THREE.Mesh;
  const uniforms = (precip.material as THREE.ShaderMaterial).uniforms;
  const volOrigin = uniforms.uVolumeOrigin!.value as THREE.Vector3;
  const occBounds = uniforms.uOcclusionBounds!.value as THREE.Vector4;
  assert.ok(Math.abs(volOrigin.x - (14 - 15)) < 0.01);
  assert.ok(Math.abs(volOrigin.y - (3 - 6)) < 0.01);
  assert.ok(Math.abs(volOrigin.z - (14 - 15)) < 0.01);
  assert.ok(Math.abs(occBounds.x - (14 - 16)) < 0.6);
  assert.ok(Math.abs(occBounds.y - (14 - 16)) < 0.6);
  assert.equal(world.weather!.isOccludedAt(108, 13, -42), true, 'shifted roof occluded');
  assert.equal(world.weather!.isOccludedAt(120, 13, -30), false, 'shifted open street wet');
  assert.match(
    THREE_V185_SHADERS.worldWeatherVert,
    /modelMatrix\s*\*\s*vec4\(localCenter,\s*1\.0\)/,
  );
  world.dispose();
};

const mkEmitter = (
  preset: 'rain' | 'snow' | 'leaf_fall',
  min: readonly [number, number, number],
  max: readonly [number, number, number],
  seed: string,
  rateScale = 1,
  stageMask = 15,
): WorldAmbientEmitter => ({ preset, shape: 'box', min, max, rateScale, seed, stageMask });

// 5 & 6. Existing v2 manifest legacy rain/snow emitters retired; combined ambient+weather budget.
const testLegacyV2ManifestAndSharedBudget = async (): Promise<void> => {
  const legacyEmitters: WorldAmbientEmitter[] = [
    mkEmitter('rain', [-32, 0, -32], [32, 40, 32], 'weather_rain_rain'),
    mkEmitter('snow', [-32, 0, -32], [32, 40, 32], 'weather_snowstorm_snow'),
    mkEmitter('leaf_fall', [0, 0, 0], [20, 8, 20], 'grove_leaves', 1, 3),
  ];
  const scene = new THREE.Scene();
  const runtime = makeMockRuntime(scene);
  const manifest = makeBaseManifest({
    worldState: {
      defaultStage: 'noon',
      timeStages: [NOON_STAGE],
      weatherPresets: Object.values(WORLD_WEATHER_PRESETS),
      nightLights: [],
      life: {
        ambientPresets: TEST_PRESETS,
        ambientEmitters: legacyEmitters,
        residents: [],
        archetypes: [],
        animals: [],
        flocks: [],
      },
    },
  });
  const world = await runtime.loadWorld('legacy_v2', {
    manifest,
    quality: 'mobile',
    streamSidecars: false,
  });
  const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 200);
  camera.position.set(10, 3, 10);
  camera.lookAt(10, 3, 0);
  world.setWeather('rain');
  world.update(10, camera);

  const particlesGroup = world.root.getObjectByName('ashfoxWorldParticles') as THREE.Group;
  assert.ok(particlesGroup, 'unrelated leaf_fall emitter preserved');
  assert.equal(particlesGroup.getObjectByName('ashfoxWorldParticles_shard_alpha'), undefined);
  const leafMesh = particlesGroup.getObjectByName(
    'ashfoxWorldParticles_cross_card_alpha',
  ) as THREE.Mesh;
  assert.ok((leafMesh.geometry as THREE.InstancedBufferGeometry).instanceCount > 0);
  world.dispose();

  const denseEmitters: WorldAmbientEmitter[] = Array.from({ length: 40 }, (_, i) =>
    mkEmitter('leaf_fall', [-8, 0, -8], [8, 8, 8], `dense_${i}`, 8),
  );
  const tier = 'mobile';
  const spec = LOOK_QUALITY_TIERS[tier];
  const budget = createWorldParticleBudget(tier);
  const wetness = new WetnessController();
  const sharedParent = new THREE.Group();
  const weather = createWorldWeatherController(sharedParent, {
    quality: tier,
    wetness,
    particleBudget: budget,
    queryColumnHeight: () => 0,
  });
  const ambient = createWorldParticlesController(sharedParent, denseEmitters, {
    quality: tier,
    presets: TEST_PRESETS,
    particleBudget: budget,
  });
  const cam = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 200);
  cam.position.set(0, 3, 14);
  cam.lookAt(0, 3, 0);

  weather.update(0.016, 'noon', { x: 1, z: 0 }, cam);
  ambient.update(0.016, 'noon', { x: 1, z: 0 }, cam.position, cam, undefined, 'clear');
  assert.equal(ambient.getStats().visibleParticles, spec.ambientParticlesMax);

  wetness.setWetness({ rainIntensity: 1 });
  weather.update(0.016, 'noon', { x: 1, z: 0 }, cam);
  ambient.update(0.016, 'noon', { x: 1, z: 0 }, cam.position, cam, undefined, 'rain');
  const ws = weather.getStats();
  const as = ambient.getStats();
  const weatherTotal = ws.visibleParticles + ws.visibleSplashes;
  assert.equal(weatherTotal, spec.weatherParticlesMax);
  assert.equal(as.visibleParticles, spec.ambientParticlesMax - weatherTotal);
  assert.ok(as.visibleParticles + weatherTotal <= spec.ambientParticlesMax);

  wetness.setWetness({ rainIntensity: 0 });
  weather.update(0.016, 'noon', { x: 1, z: 0 }, cam);
  ambient.update(0.016, 'noon', { x: 1, z: 0 }, cam.position, cam, undefined, 'clear');
  assert.equal(ambient.getStats().visibleParticles, spec.ambientParticlesMax);
  weather.dispose();
  ambient.dispose();
};

const run = async (): Promise<void> => {
  testRainStreakFrontFacing();
  await testRoofsAboveTerrainMax();
  await testExplicitZeroAndLegacyOmitted();
  await testCameraRigAndTranslatedWorldRoot();
  await testLegacyV2ManifestAndSharedBudget();
  console.log('worldweatherfix tests ok');
};

const pending = run();
(
  globalThis as typeof globalThis & { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(pending);

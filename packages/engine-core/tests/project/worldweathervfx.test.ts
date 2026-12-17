import { testWorldAmbient } from '../support/look';
import { STD_AMBIENT_PATH, STD_AMBIENT_SOURCE } from '../support/worldparticles';
import { pickWorldAmbientPresets } from '../../src/compiler/world/village/ambient';
import { WorldInputError } from '../../src/project/world';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  LOOK_QUALITY_TIERS,
  type LookQualityTier,
} from '../../../../packages/library/sdk/spec/look';
import {
  WetnessController,
  queryChunkOccluderTop,
  weatherRainTarget,
  weatherSnowTarget,
  type WetShelterChunk,
} from '../../../../packages/library/sdk/spec/wetness';
import {
  WeatherOcclusionMap,
  createAshfoxRuntime,
  createWorldWeatherController,
  type AshfoxWorldManifest,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { THREE_V185_SHADERS } from '../../../../packages/library/sdk/three/adapters/v185/shaderAdapter';
import { environment } from '../../src/compiler/world/ambientDesign';

const TIERS: readonly LookQualityTier[] = ['ultra', 'high', 'balanced', 'mobile'];

// 1. Single-authority precipKind in environment.profiles and LOOK_QUALITY_TIERS weather keys.
{
  assert.equal(environment.profiles.clear.precipKind, 'none');
  assert.equal(environment.profiles.rain.precipKind, 'rain');
  assert.equal(environment.profiles.snowstorm.precipKind, 'snow');
  assert.equal(environment.profiles.ashfall.precipKind, 'ash');

  assert.equal(weatherRainTarget(environment.profiles.rain), 0.72);
  assert.equal(weatherRainTarget(environment.profiles.snowstorm), 0);
  assert.equal(weatherRainTarget(environment.profiles.ashfall), 0);
  assert.equal(weatherSnowTarget(environment.profiles.snowstorm), 0.85);
  assert.equal(weatherSnowTarget(environment.profiles.rain), 0);
  assert.equal(weatherSnowTarget(environment.profiles.ashfall), 0);

  assert.equal(LOOK_QUALITY_TIERS.ultra.weatherParticlesMax, 16384);
  assert.equal(LOOK_QUALITY_TIERS.high.weatherParticlesMax, 8192);
  assert.equal(LOOK_QUALITY_TIERS.balanced.weatherParticlesMax, 4096);
  assert.equal(LOOK_QUALITY_TIERS.mobile.weatherParticlesMax, 1024);
  assert.equal(LOOK_QUALITY_TIERS.ultra.weatherSplashes, true);
  assert.equal(LOOK_QUALITY_TIERS.high.weatherSplashes, true);
  assert.equal(LOOK_QUALITY_TIERS.balanced.weatherSplashes, true);
  assert.equal(LOOK_QUALITY_TIERS.mobile.weatherSplashes, false);

  assert.match(THREE_V185_SHADERS.worldWeatherVert, /uOcclusionMap/);
  assert.match(THREE_V185_SHADERS.worldWeatherVert, /uWind/);
  assert.match(THREE_V185_SHADERS.worldWeatherVert, /uMode/);
  assert.match(THREE_V185_SHADERS.worldWeatherFrag, /uMode/);
}

// 2. AC 1: Zero-cost when precipIntensity === 0 (nothing renders, occlusion map not allocated).
{
  const parent = new THREE.Group();
  const wetness = new WetnessController();
  const weather = createWorldWeatherController(parent, {
    wetness,
    quality: 'high',
  });
  const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 200);
  camera.position.set(16, 4, 16);
  weather.update(0.016, 'noon', { x: 2, z: 0 }, camera);

  const stats = weather.getStats();
  assert.equal(stats.kind, 'none');
  assert.equal(stats.intensity, 0);
  assert.equal(stats.drawCalls, 0);
  assert.equal(stats.visibleParticles, 0);
  assert.equal(stats.visibleSplashes, 0);
  assert.equal(stats.occlusionAllocated, false);
  assert.equal(stats.occlusionUpdates, 0);
  assert.equal(weather.group.children.length, 0);
  weather.dispose();
}

// 3. AC 2: Top-down occlusion map — roof, bridge, overhang, open street, cell-boundary caching.
{
  const manifest = {
    size: 64,
    chunkSize: 32,
  };
  const chunk: WetShelterChunk = {
    cx: 0,
    cz: 0,
    boxColliders: [
      { min: [4, 7, 4], max: [12, 8, 12], kind: 'structure' },
      { min: [16, 5, 4], max: [24, 6, 12], kind: 'bridge' },
      { min: [4, 5, 16], max: [10, 6, 22], kind: 'overhang' },
    ],
  };

  assert.equal(
    queryChunkOccluderTop(chunk, manifest, 20, 20),
    -Infinity,
    'open street has no roof',
  );
  const queryTop = (x: number, z: number): number => {
    const streetY = 2;
    if (x < 0 || z < 0 || x >= 32 || z >= 32) return streetY;
    const roofY = queryChunkOccluderTop(chunk, manifest, x, z);
    return Number.isFinite(roofY) && roofY > streetY ? roofY : streetY;
  };

  assert.ok(Math.abs(queryTop(8, 8) - 8) < 0.05, 'roof occluder height = 8');
  assert.ok(Math.abs(queryTop(20, 8) - 6) < 0.05, 'bridge occluder height = 6');
  assert.ok(Math.abs(queryTop(7, 19) - 6) < 0.05, 'overhang occluder height = 6');
  assert.ok(Math.abs(queryTop(20, 20) - 2) < 0.05, 'open street height = 2');

  const occ = new WeatherOcclusionMap({
    resolution: 64,
    spanM: 32,
    heightRange: [0, 16],
    queryHeight: queryTop,
  });
  assert.equal(occ.isAllocated(), false, 'occlusion map is lazy until first update');
  assert.equal(occ.getStats().updates, 0);

  // First update allocates and bakes.
  assert.equal(occ.update(12, 12), true);
  assert.equal(occ.isAllocated(), true);
  assert.equal(occ.getStats().updates, 1);

  // Sub-cell camera movement does NOT re-bake (cellSize = 32 / 64 = 0.5 m).
  assert.equal(occ.update(12.1, 12.15), false);
  assert.equal(occ.getStats().updates, 1);

  // Crossing a cell boundary triggers exactly one re-bake.
  assert.equal(occ.update(12.6, 12.15), true);
  assert.equal(occ.getStats().updates, 2);

  // Under roof / bridge / overhang -> occluded (dry); above them and in open street -> wet.
  assert.equal(occ.isOccludedAt(8, 3, 8), true, 'dry under building roof');
  assert.equal(occ.isOccludedAt(8, 9, 8), false, 'precip falls above building roof');
  assert.equal(occ.isOccludedAt(20, 3, 8), true, 'dry under bridge deck');
  assert.equal(occ.isOccludedAt(20, 7, 8), false, 'precip falls above bridge deck');
  assert.equal(occ.isOccludedAt(7, 3, 19), true, 'dry under overhang/arcade');
  assert.equal(occ.isOccludedAt(20, 3, 20), false, 'open street receives precipitation');

  // Flat open street and flat roof top are valid splash surfaces; sheer wall edge is not.
  assert.equal(occ.isSplashSurfaceAt(20, 20), true, 'flat street spawns splashes');
  assert.equal(occ.isSplashSurfaceAt(8, 8), true, 'flat roof top spawns splashes');
  assert.equal(occ.isSplashSurfaceAt(4.1, 8), false, 'vertical wall drop suppresses splashes');

  // markDirty() forces re-bake even without camera movement.
  occ.markDirty();
  assert.equal(occ.update(12.6, 12.15), true);
  assert.equal(occ.getStats().updates, 3);
  occ.dispose();
}

// 4. AC 3 & AC 4: Integrated world runtime — shared WetnessController intensity, drawCalls <= 2, tier caps.
const runWorldIntegration = async (): Promise<void> => {
  const scene = new THREE.Scene();
  const makeGroup = (): THREE.Group => {
    const group = new THREE.Group();
    const mesh = new THREE.Mesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshStandardMaterial({ name: 'world_terrain' }),
    );
    mesh.position.set(16, 0, 16);
    group.add(mesh);
    return group;
  };
  const runtime = createAshfoxRuntime({
    scene,
    loader: {
      loadAsync: async () => ({ scene: makeGroup(), animations: [] }),
    } as never,
  });
  const manifest = {
    schemaVersion: 1,
    id: 'weather_vfx_test',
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
      timeStages: [
        {
          stage: 'noon',
          sunElevationDeg: 55,
          sunAzimuthDeg: 180,
          skyColor: '#4c88d4',
          horizonColor: '#c4def5',
          fogColor: '#cfe4f7',
          fogDensity: 0.001,
          ambientRgb: [0.9, 0.92, 0.96],
        },
      ],
      weatherPresets: Object.values(environment.profiles),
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
  } as unknown as AshfoxWorldManifest;

  const { clear, rain, snowstorm } = environment.profiles;
  const custom = { ...rain, preset: 'drizzle', precipIntensity: 0.31 };
  for (const next of [rain, snowstorm, custom]) {
    const isolated = await runtime.loadWorld('initial_' + next.preset, {
      manifest: {
        ...manifest,
        worldState: { ...manifest.worldState!, weatherPresets: [clear, next] },
      },
      streamSidecars: false,
    });
    try {
      isolated.update(30);
      assert.equal(isolated.activeWeather, 'clear');
      assert.deepEqual(isolated.getWetness(), {
        rainIntensity: 0,
        surfaceWetness: 0,
        puddleCoverage: 0,
      });
      const weather = isolated.weather!;
      weather.update(1, 'noon');
      assert.equal(weather.getStats().kind, 'none');
      assert.equal(weather.getStats().intensity, 0);
      assert.equal(weather.getStats().drawCalls, 0);
      assert.equal(isolated.setWeather(next.preset)?.preset, next.preset);
      isolated.update(30);
      assert.equal(weather.getStats().kind, next.precipKind);
      assert.ok(weather.getStats().intensity > 0);
      assert.ok(Math.abs(isolated.getWetness().rainIntensity - weatherRainTarget(next)) < 0.001);
    } finally {
      isolated.dispose();
    }
  }
  const world = await runtime.loadWorld('weather_vfx_test', { manifest, streamSidecars: false });
  world.attachAtmosphere();
  await world.loadChunk(1, 1);

  const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 200);
  camera.position.set(14, 3, 14);
  world.update(0.016, camera);

  // AC 1 in live world: clear weather renders 0 draws and allocates no occlusion map.
  assert.ok(world.weather, 'world exposes weather VFX controller');
  const clearStats = world.weather.getStats();
  assert.equal(clearStats.drawCalls, 0);
  assert.equal(clearStats.occlusionAllocated, false);
  assert.equal(world.getWetness().rainIntensity, 0);

  // AC 3: Rain intensity on screen and wetness on surfaces share the exact WetnessController value.
  assert.equal(world.setWeather('rain')?.preset, 'rain');
  world.update(10, camera);
  const rainStats = world.weather.getStats();
  const wetness = world.getWetness();
  const atmoRain = world.atmosphere!.getWetnessUniforms().uAshfoxRainIntensity.value;
  assert.equal(rainStats.kind, 'rain');
  assert.equal(rainStats.intensity, wetness.rainIntensity, 'weather VFX reads WetnessController');
  assert.equal(rainStats.intensity, atmoRain, 'weather VFX and surface shader share intensity');
  assert.ok(rainStats.intensity > 0.5, 'rain intensity ramped up');
  assert.equal(rainStats.occlusionAllocated, true);
  assert.equal(rainStats.drawCalls, 2, 'rain + splashes <= 2 draws');
  assert.ok(
    rainStats.visibleParticles + rainStats.visibleSplashes <=
      LOOK_QUALITY_TIERS.high.weatherParticlesMax,
  );
  assert.equal(world.weather.isOccludedAt(8, 3, 8), true, 'world occludes rain under roof');
  assert.equal(world.weather.isOccludedAt(20, 3, 8), true, 'world occludes rain under bridge');
  assert.equal(world.weather.isOccludedAt(20, 3, 20), false, 'world allows rain on open street');

  // Direct setWetness override propagates identically to weather VFX and surface wetness.
  world.setWetness({ rainIntensity: 0.35 });
  world.update(0.016, camera);
  assert.equal(world.weather.getStats().intensity, 0.35);
  assert.equal(world.atmosphere!.getWetnessUniforms().uAshfoxRainIntensity.value, 0.35);

  // Snowstorm uses the same WetnessController snow channel without wetting surfaces as rain.
  assert.equal(world.setWeather('snowstorm')?.preset, 'snowstorm');
  world.update(25, camera);
  const snowStats = world.weather.getStats();
  assert.equal(snowStats.kind, 'snow');
  assert.ok(snowStats.intensity > 0.7, 'snow intensity ramped up via WetnessController');
  assert.ok(world.getWetness().rainIntensity < 0.05, 'snowstorm does not drive rain wetness');
  assert.equal(snowStats.drawCalls, 1, 'snow renders 1 draw call without splashes');
  assert.equal(snowStats.visibleSplashes, 0);

  // Volcanic ash is dry and never generates impacts.
  world.setWetness({ rainIntensity: 0, surfaceWetness: 0 });
  assert.equal(world.setWeather('ashfall')?.preset, 'ashfall');
  world.update(45, camera);
  const ashStats = world.weather.getStats();
  assert.equal(ashStats.kind, 'ash');
  assert.equal(ashStats.drawCalls, 1);
  assert.ok(ashStats.visibleParticles > 0);
  assert.equal(ashStats.visibleSplashes, 0);
  assert.equal(world.getWetness().surfaceWetness, 0);
  assert.equal(world.getWetness().rainIntensity, 0);

  // Back to clear -> 0 draw calls.
  assert.equal(world.setWeather('clear')?.preset, 'clear');
  world.update(45, camera);
  assert.equal(world.weather.getStats().drawCalls, 0);

  world.dispose();
};

// 5. AC 4: All 4 LOOK_QUALITY_TIERS obey drawCalls <= 2 and weatherParticlesMax budget.
{
  const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 200);
  camera.position.set(16, 4, 16);
  for (const tier of TIERS) {
    const spec = LOOK_QUALITY_TIERS[tier];
    const parent = new THREE.Group();
    const wetness = new WetnessController();
    wetness.setWetness({ rainIntensity: 1 });
    const weather = createWorldWeatherController(parent, {
      wetness,
      quality: tier,
      queryColumnHeight: () => 1,
    });
    weather.update(0.016, 'noon', { x: 6, z: 2 }, camera);
    const rainStats = weather.getStats();
    const expectedRainDraws = spec.weatherSplashes ? 2 : 1;
    assert.equal(rainStats.drawCalls, expectedRainDraws, `${tier} rain draw calls`);
    assert.ok(rainStats.drawCalls <= 2, `${tier} drawCalls <= 2`);
    assert.ok(
      rainStats.visibleParticles + rainStats.visibleSplashes <= spec.weatherParticlesMax,
      `${tier} stays within weatherParticlesMax`,
    );
    if (!spec.weatherSplashes) {
      assert.equal(rainStats.visibleSplashes, 0, `${tier} disables splashes`);
    } else {
      assert.ok(rainStats.visibleSplashes > 0, `${tier} enables splashes`);
    }

    // Switch to snow -> always 1 draw call, 0 splashes.
    wetness.setWetness({ rainIntensity: 0 });
    wetness.setSnowIntensity(1);
    weather.update(0.016, 'noon', { x: 4, z: 1 }, camera);
    const snowStats = weather.getStats();
    assert.equal(snowStats.kind, 'snow');
    assert.equal(snowStats.drawCalls, 1, `${tier} snow draw calls`);
    assert.equal(snowStats.visibleSplashes, 0);
    assert.ok(snowStats.visibleParticles <= spec.weatherParticlesMax);
    weather.dispose();
  }
}

const pending = runWorldIntegration().then(() => {
  console.log('worldweathervfx tests ok');
});
(
  globalThis as typeof globalThis & { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(pending);

const customWeather = (binding: string) =>
  testWorldAmbient(
    'storm.ashfox',
    new Map([
      [
        STD_AMBIENT_PATH,
        STD_AMBIENT_SOURCE.replace(
          /export design Rain : ambient_effect \{[^}]+\}/,
          (rain) => rain + '\n  ' + rain.replace('Rain :', 'MistTrail :'),
        )
          .replace('label = rain;', 'label = shower;')
          .replace('wetness = 0.72;', 'wetness = 0.13;')
          .replace('effect = rain; impact = splash;', binding),
      ],
    ]),
  );
for (const invalid of [
  'impact = splash;',
  'effect = rain; impact = unknown;',
  'effect = rain; impact = chimney_smoke;',
]) {
  assert.throws(() => customWeather(invalid), WorldInputError);
}

for (const [binding, expected, draws] of [
  ['effect = mist_trail; impact = ember;', ['ember', 'mist_trail'], 2],
  ['effect = rain; impact = ember;', ['ember', 'rain'], 2],
  ['effect = rain;', ['rain'], 1],
  ['', [], 0],
] as const) {
  const ambient = customWeather(binding);
  const row = ambient.weather.get('shower')!.profile;
  const ambientPresets = pickWorldAmbientPresets(ambient, [], [row]);
  assert.deepEqual(Object.keys(ambientPresets), expected);
  assert.equal(weatherRainTarget(row), 0.13);
  assert.equal(weatherSnowTarget(row), 0);
  const wetness = new WetnessController();
  wetness.setTargetRain(weatherRainTarget(row), row.precipIntensity);
  wetness.update(60);
  assert.ok(Math.abs(wetness.getState().rainIntensity - 0.13) < 0.001);
  const weather = createWorldWeatherController(new THREE.Group(), {
    wetness,
    quality: 'high',
    worldState: {
      defaultStage: 'noon',
      timeStages: [],
      nightLights: [],
      weatherPresets: [row],
      life: {
        ambientPresets,
        ambientEmitters: [],
        residents: [],
        animals: [],
        flocks: [],
        residentModels: [],
      },
    },
  });
  weather.update(0.01, 'noon');
  const stats = weather.getStats();
  assert.equal(stats.drawCalls, draws);
  assert.equal(stats.visibleSplashes > 0, draws === 2);
  if (draws) assert.ok(Math.abs(stats.intensity - 0.72) < 0.001);
  weather.dispose();
}

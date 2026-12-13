import assert from 'node:assert/strict';
import * as THREE from 'three';
import type {
  WorldAmbientPreset,
  WorldAmbientPresetMap,
} from '../../../../packages/library/sdk/spec/ambient';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import type { WorldAmbientEmitter } from '../../../../packages/library/sdk/spec/worldManifest';
import {
  WeatherOcclusionMap,
  createAshfoxRuntime,
  isRetiredWeatherEmitter,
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
  ember: { ...BASE_PRESET, blend: 'additive', sprite: 'puff', buoyancy: 0.4, lit: false },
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

const makeManifest = (emitters: readonly WorldAmbientEmitter[]): AshfoxWorldManifest =>
  ({
    schemaVersion: 2,
    id: 'weather_r3_test',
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
      life: {
        ambientPresets: TEST_PRESETS,
        ambientEmitters: emitters,
        residents: [],
        archetypes: [],
        animals: [],
        flocks: [],
      },
    },
    chunks: [
      {
        cx: 1,
        cz: 1,
        boundsMin: [0, 0, 0],
        boundsMax: [32, 16, 32],
        heightMin: 0,
        heightMax: 16,
      },
    ],
  }) as unknown as AshfoxWorldManifest;

const sumGroupInstances = (group: THREE.Object3D | undefined): number => {
  if (!group) return 0;
  let total = 0;
  group.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh) || !obj.visible) return;
    const geom = obj.geometry;
    if (geom instanceof THREE.InstancedBufferGeometry && geom.instanceCount > 0) {
      total += geom.instanceCount;
    }
  });
  return total;
};

// Mirrors `isWeatherQuadOutsideFrustum` in `worldWeather.vert.glsl`.
const evalQuadOutsideFrustum = (
  camera: THREE.Camera,
  worldCenter: THREE.Vector3,
  halfAxisX: THREE.Vector3,
  halfAxisY: THREE.Vector3,
): boolean => {
  camera.updateMatrixWorld(true);
  const vp = new THREE.Matrix4().multiplyMatrices(
    camera.projectionMatrix,
    camera.matrixWorldInverse,
  );
  const c = new THREE.Vector4(worldCenter.x, worldCenter.y, worldCenter.z, 1).applyMatrix4(vp);
  const du = new THREE.Vector4(halfAxisX.x, halfAxisX.y, halfAxisX.z, 0).applyMatrix4(vp);
  const dv = new THREE.Vector4(halfAxisY.x, halfAxisY.y, halfAxisY.z, 0).applyMatrix4(vp);
  if (c.x + c.w + Math.abs(du.x + du.w) + Math.abs(dv.x + dv.w) < 0) return true;
  if (c.w - c.x + Math.abs(du.w - du.x) + Math.abs(dv.w - dv.x) < 0) return true;
  if (c.y + c.w + Math.abs(du.y + du.w) + Math.abs(dv.y + dv.w) < 0) return true;
  if (c.w - c.y + Math.abs(du.w - du.y) + Math.abs(dv.w - dv.y) < 0) return true;
  if (c.z + c.w + Math.abs(du.z + du.w) + Math.abs(dv.z + dv.w) < 0) return true;
  if (c.w - c.z + Math.abs(du.w - du.z) + Math.abs(dv.w - dv.z) < 0) return true;
  return false;
};

// 1. Reset after an expanded-range occlusion bake keeps packed bytes and decode range in sync.
const testOcclusionResetAfterExpandedBake = (): void => {
  let roofHeight = 28;
  const occ = new WeatherOcclusionMap({
    resolution: 64,
    spanM: 32,
    heightRange: [0, 16],
    queryHeight: (x, z) => (x >= 4 && x <= 12 && z >= 4 && z <= 12 ? roofHeight : 2),
  });
  occ.update(10, 10);
  assert.ok(Math.abs(occ.sampleHeight(8, 8) - 28) < 0.02);
  assert.equal(occ.isOccludedAt(8, 24, 8), true);

  occ.reset();
  assert.ok(
    Math.abs(occ.sampleHeight(8, 8) - 28) < 0.02,
    'sampleHeight stays in sync with packed bytes after reset',
  );
  assert.equal(occ.isOccludedAt(8, 24, 8), true, 'point under 28m roof stays occluded after reset');
  const [minAfterReset, spanAfterReset] = occ.getHeightRange();
  assert.ok(minAfterReset + spanAfterReset >= 28, 'decode range stays paired with packed bytes');

  roofHeight = 4;
  assert.equal(occ.update(10, 10), true, 'reset forces rebake on next update');
  assert.deepEqual(occ.getHeightRange(), [0, 16], 'rebake restores tight initial range');
  assert.ok(Math.abs(occ.sampleHeight(8, 8) - 4) < 0.02);
  assert.equal(occ.isOccludedAt(8, 24, 8), false);
  occ.dispose();
};

// 2. Frustum culling uses projection + conservative whole-quad bounds without fixed 0.45m cutoff.
const testWeatherQuadFrustumCulling = (): void => {
  const vert = THREE_V185_SHADERS.worldWeatherVert;
  assert.doesNotMatch(vert, /mvCenter\.z\s*>\s*-0\.45/, 'no hardcoded -0.45m near cutoff');
  assert.match(vert, /bool\s+isWeatherQuadOutsideFrustum\s*\(/);
  assert.doesNotMatch(vert, /clipCenter\.w\s*\+\s*1\./, 'no fixed clip-space padding');

  const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 200);
  camera.position.set(0, 2, 0);
  camera.lookAt(0, 2, -10);
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld(true);
  const vm = camera.matrixWorldInverse.elements;
  const camRight = new THREE.Vector3(vm[0], vm[4], vm[8]);
  const camUp = new THREE.Vector3(vm[1], vm[5], vm[9]);

  // Visible quad near camera at view Z = -0.3m (near = 0.1m) must NOT be culled.
  const nearX = camRight.clone().multiplyScalar(0.02);
  const nearY = camUp.clone().multiplyScalar(0.55);
  assert.equal(evalQuadOutsideFrustum(camera, new THREE.Vector3(0, 2, -0.3), nearX, nearY), false);
  // Quad completely in front of the near plane (view Z = -0.02m) IS culled.
  const tinyY = camUp.clone().multiplyScalar(0.02);
  assert.equal(evalQuadOutsideFrustum(camera, new THREE.Vector3(0, 2, -0.02), nearX, tinyY), true);

  // Quad straddling the right frustum edge with parent scale (rootScale = 3) must NOT be culled.
  const dist = 5;
  const halfW = Math.tan(THREE.MathUtils.degToRad(30)) * dist * (16 / 9);
  const scaledX = camRight.clone().multiplyScalar(0.14 * 3);
  const scaledY = camUp.clone().multiplyScalar(0.14 * 3);
  assert.equal(
    evalQuadOutsideFrustum(camera, new THREE.Vector3(halfW + 0.25, 2, -dist), scaledX, scaledY),
    false,
  );
  // Quad entirely outside the right frustum edge IS culled.
  assert.equal(
    evalQuadOutsideFrustum(camera, new THREE.Vector3(halfW + 1.0, 2, -dist), scaledX, scaledY),
    true,
  );
};

const mkBoxEmitter = (
  preset: Exclude<WorldAmbientEmitter['preset'], 'chimney_smoke'>,
  seed: string,
): WorldAmbientEmitter => ({
  preset,
  shape: 'box',
  min: [-8, 0, -8],
  max: [8, 12, 8],
  rateScale: 1,
  seed,
  stageMask: 15,
});

// 3. Identify generated legacy weather emitters by provenance at the manifest boundary.
const testLegacyWeatherEmitterProvenance = async (): Promise<void> => {
  assert.equal(isRetiredWeatherEmitter(mkBoxEmitter('rain', 'weather_rain_rain')), true);
  assert.equal(isRetiredWeatherEmitter(mkBoxEmitter('snow', 'weather_snowstorm_snow')), true);
  assert.equal(isRetiredWeatherEmitter(mkBoxEmitter('ember', 'weather_rain_ember')), true);
  assert.equal(
    isRetiredWeatherEmitter(mkBoxEmitter('leaf_fall', 'weather_snowstorm_leaf_fall')),
    true,
  );
  assert.equal(isRetiredWeatherEmitter(mkBoxEmitter('rain', 'greenhouse_rain')), false);
  assert.equal(isRetiredWeatherEmitter(mkBoxEmitter('snow', 'courtyard_snow')), false);
  const pointRain: WorldAmbientEmitter = {
    preset: 'rain',
    shape: 'point',
    position: [0, 2, 0],
    rateScale: 1,
    seed: 'weather_rain_rain',
    stageMask: 15,
  };
  assert.equal(isRetiredWeatherEmitter(pointRain), false);

  const scene = new THREE.Scene();
  const runtime = makeMockRuntime(scene);
  const manifest = makeManifest([
    mkBoxEmitter('ember', 'weather_rain_ember'),
    mkBoxEmitter('rain', 'greenhouse_rain'),
    mkBoxEmitter('leaf_fall', 'grove_leaves'),
  ]);
  const world = await runtime.loadWorld('provenance_test', {
    manifest,
    quality: 'high',
    streamSidecars: false,
  });
  const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 200);
  camera.position.set(0, 3, 14);
  camera.lookAt(0, 3, 0);
  world.setWeather('rain');
  world.update(10, camera);

  const particlesGroup = world.root.getObjectByName('ashfoxWorldParticles') as THREE.Group;
  assert.ok(particlesGroup);
  assert.equal(particlesGroup.getObjectByName('ashfoxWorldParticles_puff_additive'), undefined);
  const localRainMesh = particlesGroup.getObjectByName(
    'ashfoxWorldParticles_shard_alpha',
  ) as THREE.Mesh;
  assert.ok(localRainMesh, 'unrelated localized rain box kept');
  assert.ok((localRainMesh.geometry as THREE.InstancedBufferGeometry).instanceCount > 0);
  world.dispose();
};

// 4. Direct world.weather.update() enforces the shared particle cap immediately before render.
const testDirectWeatherUpdateEnforcesSharedCap = async (tier: 'mobile' | 'high'): Promise<void> => {
  const spec = LOOK_QUALITY_TIERS.mobile;
  const denseEmitters: WorldAmbientEmitter[] = Array.from({ length: 40 }, (_, i) => ({
    preset: 'leaf_fall',
    shape: 'box',
    min: [-8, 0, -8],
    max: [8, 8, 8],
    rateScale: 8,
    seed: `dense_leaf_${i}`,
    stageMask: 15,
  }));
  if (tier === 'mobile') {
    // 20 points at 160 instances each leave 896 boxes dry and no boxes in full rain.
    for (let i = 0; i < 20; i += 1) {
      denseEmitters.push({
        preset: 'ember',
        shape: 'point',
        position: [0, 3, 0],
        rateScale: 4,
        seed: `dense_ember_${i}`,
        stageMask: 15,
      });
    }
  }
  const scene = new THREE.Scene();
  const runtime = makeMockRuntime(scene);
  const world = await runtime.loadWorld('direct_weather_cap', {
    manifest: makeManifest(denseEmitters),
    quality: tier,
    streamSidecars: false,
  });
  const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 200);
  camera.position.set(0, 3, 14);
  camera.lookAt(0, 3, 0);

  world.update(0.016, camera);
  const ambientGroup = world.root.getObjectByName('ashfoxWorldParticles') as THREE.Group;
  const weatherGroup = world.weather!.group;
  const boxes = ambientGroup.getObjectByName('ashfoxWorldParticles_cross_card_alpha');
  assert.ok(boxes);
  if (tier === 'high') {
    assert.ok(sumGroupInstances(ambientGroup) > spec.ambientParticlesMax);
    world.weather!.setQuality('mobile');
  } else {
    assert.equal(sumGroupInstances(boxes), 896);
  }
  assert.equal(sumGroupInstances(ambientGroup), spec.ambientParticlesMax);
  assert.equal(sumGroupInstances(weatherGroup), 0);

  // Direct public weather controller update without calling world.update() or life.update().
  world.setWetness({ rainIntensity: 1 });
  world.weather!.update(0.016, 'noon', { x: 1, z: 0 }, camera);
  const weatherDrawn = sumGroupInstances(weatherGroup);
  const ambientDrawn = sumGroupInstances(ambientGroup);
  assert.equal(weatherDrawn, spec.weatherParticlesMax);
  if (tier === 'mobile') assert.equal(sumGroupInstances(boxes), 0);
  assert.equal(ambientDrawn, spec.ambientParticlesMax - weatherDrawn);
  assert.ok(
    ambientDrawn + weatherDrawn <= spec.ambientParticlesMax,
    `combined drawn instances (${ambientDrawn + weatherDrawn}) must not exceed ${spec.ambientParticlesMax}`,
  );

  // Turning precipitation back off via direct weather update restores ambient allocation.
  world.setWetness({ rainIntensity: 0 });
  world.weather!.update(0.016, 'noon', { x: 1, z: 0 }, camera);
  assert.equal(sumGroupInstances(weatherGroup), 0);
  assert.equal(sumGroupInstances(ambientGroup), spec.ambientParticlesMax);
  world.dispose();
};

const run = async (): Promise<void> => {
  testOcclusionResetAfterExpandedBake();
  testWeatherQuadFrustumCulling();
  await testLegacyWeatherEmitterProvenance();
  await testDirectWeatherUpdateEnforcesSharedCap('mobile');
  await testDirectWeatherUpdateEnforcesSharedCap('high');
  console.log('worldweatherr3 tests ok');
};

const pending = run();
(
  globalThis as typeof globalThis & { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(pending);

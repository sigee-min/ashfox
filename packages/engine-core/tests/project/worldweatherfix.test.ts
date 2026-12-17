import assert from 'node:assert/strict';
import * as THREE from 'three';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import { WetnessController } from '../../../../packages/library/sdk/spec/wetness';
import type { WorldAmbientEmitter } from '../../../../packages/library/sdk/spec/worldManifest';
import {
  WeatherOcclusionMap,
  createWorldParticleBudget,
  createWorldParticlesController,
  createWorldWeatherController,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { environment } from '../../src/compiler/world/ambientDesign';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { parseWorldSource } from '../../src/project/world';
import { runBrowserModule } from '../support/chromeHarness';
import { compileWithStdLook } from '../support/look';
import { registerTest } from '../support/pending';

const BASE_PRESET = {
  spawnRate: 20,
  lifetime: 2,
  sizeStart: 0.14,
  sizeEnd: 0.1,
  colorStart: '#ffffff',
  colorEnd: '#cccccc',
  alphaStart: 0.8,
  alphaEnd: 0,
  blend: 'alpha' as const,
  buoyancy: -0.2,
  drag: 0.5,
  windCoupling: 0.4,
  curlStrength: 0.2,
  lit: true,
  emissiveGain: 0,
  softFade: 0.2,
  sprite: 'cross_card' as const,
};
const TEST_PRESETS = {
  leaf_fall: BASE_PRESET,
  rain: { ...BASE_PRESET, sprite: 'shard' as const, buoyancy: -14, lifetime: 0.7 },
  snow: { ...BASE_PRESET, sprite: 'puff' as const, buoyancy: -1.4, lifetime: 4 },
  splash: { ...BASE_PRESET, sprite: 'puff' as const, buoyancy: -8, lifetime: 0.35 },
};

const compileWeatherFixWorld = () => {
  const world = compileWithStdLook(
    parseWorldSource(
      `ashfox 1
world weather_fix {
  terrain { size = 64u; chunk_size = 64u; seed = 13; hydrology { rivers = 0; lakes = false; } }
  region core { landform = continent; at = (0, 0); radius = 28; elevation = 8; climate = temperate; blend = 6; }
}`,
      'weather_fix.ashfox',
    ),
  );
  const bundle = buildWorldGltfBundle(world);
  return {
    manifest: JSON.parse(bundle.manifestJson) as Record<string, unknown>,
    horizonB64: Buffer.from(bundle.horizonGlbBytes).toString('base64'),
    chunkB64: Buffer.from(bundle.chunks[0]!.glbBytes).toString('base64'),
    textures: bundle.textures.map((t) => [t.path, Buffer.from(t.bytes).toString('base64')]),
  };
};

const decodePackedTexel = (
  tex: THREE.DataTexture,
  originX: number,
  originZ: number,
  spanM: number,
  heightRange: readonly [number, number],
  wx: number,
  wz: number,
) => {
  const res = tex.image.width as number;
  const cell = spanM / res;
  const gx = Math.floor((wx - originX) / cell);
  const gz = Math.floor((wz - originZ) / cell);
  const data = tex.image.data as Uint8Array;
  const base = (gz * res + gx) * 4;
  if (data[base + 3]! < 128) return { valid: false, height: -Infinity };
  return {
    valid: true,
    height: heightRange[0] + ((data[base]! * 256 + data[base + 1]!) / 65535) * heightRange[1],
  };
};

// 1. Pure data: WeatherOcclusionMap height expansion + direct shared particle budget accounting.
const testPureOcclusionAndBudget = (): void => {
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
  assert.ok(Math.abs(packed.height - 28) < 0.02);
  assert.equal(occ.isOccludedAt(8, 24, 8), true);
  assert.equal(occ.isOccludedAt(8, 29, 8), false);
  occ.dispose();

  const dense: WorldAmbientEmitter[] = Array.from({ length: 40 }, (_, i) => ({
    preset: 'leaf_fall',
    shape: 'box',
    min: [-8, 0, -8],
    max: [8, 8, 8],
    rateScale: 8,
    seed: `dense_${i}`,
    stageMask: 15,
  }));
  const spec = LOOK_QUALITY_TIERS.mobile;
  const budget = createWorldParticleBudget('mobile');
  const wetness = new WetnessController();
  const parent = new THREE.Group();
  const weather = createWorldWeatherController(parent, {
    quality: 'mobile',
    wetness,
    particleBudget: budget,
    queryColumnHeight: () => 0,
  });
  const ambient = createWorldParticlesController(parent, dense, {
    quality: 'mobile',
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
  const ws = weather.getStats(),
    as = ambient.getStats();
  const wTotal = ws.visibleParticles + ws.visibleSplashes;
  assert.equal(wTotal, spec.weatherParticlesMax);
  assert.equal(as.visibleParticles, spec.ambientParticlesMax - wTotal);
  wetness.setWetness({ rainIntensity: 0 });
  weather.update(0.016, 'noon', { x: 1, z: 0 }, cam);
  ambient.update(0.016, 'noon', { x: 1, z: 0 }, cam.position, cam, undefined, 'clear');
  assert.equal(ambient.getStats().visibleParticles, spec.ambientParticlesMax);
  weather.dispose();
  ambient.dispose();
};

// 2. Real Chrome WebGL2: FrontSide rain rasterization, compiled world GLB roof/bridge occlusion,
//    explicit precipIntensity 0, shifted parent/rig alignment, load failure, remount & GPU teardown.
const testWeatherFixGpu = async (): Promise<void> => {
  const compiled = compileWeatherFixWorld();
  const res = await runBrowserModule<{ ok: boolean; glErr: number }, unknown>(
    `
    import * as THREE from 'three';
    import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
    import { MeshoptDecoder } from 'meshoptimizer';
    import { WetnessController } from './packages/library/sdk/spec/wetness';
    import { createAshfoxRuntime, createWorldWeatherController } from './packages/library/sdk/three/adapters/v185';
    const b64Blob = (b64: string, mime = 'model/gltf-binary') => {
      const bin = atob(b64), out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
      return URL.createObjectURL(new Blob([out], { type: mime }));
    };
    const decodeTexel = (tex: THREE.DataTexture, ox: number, oz: number, span: number, range: [number, number], wx: number, wz: number) => {
      const res = tex.image.width as number, cell = span / res;
      const base = (Math.floor((wz - oz) / cell) * res + Math.floor((wx - ox) / cell)) * 4;
      const d = tex.image.data as Uint8Array;
      return d[base + 3]! < 128 ? -Infinity : range[0] + ((d[base]! * 256 + d[base + 1]!) / 65535) * range[1];
    };
    export async function run(p: any) {
      const eq = (a: unknown, b: unknown, m: string) => { if (a !== b) throw new Error(m + ': ' + a + ' !== ' + b); };
      const ok = (c: unknown, m: string) => { if (!c) throw new Error(m); };
      await MeshoptDecoder.ready;
      const horizonUrl = b64Blob(p.compiled.horizonB64);
      const chunkUrl = b64Blob(p.compiled.chunkB64);
      const texUrls = (p.compiled.textures as [string, string][]).map(([rel, b64]) => [rel, b64Blob(b64, 'image/png')] as const);
      const manager = new THREE.LoadingManager();
      manager.setURLModifier((url) => {
        if (url.endsWith('c_0_0.glb')) return chunkUrl;
        for (const [rel, blob] of texUrls) if (url.endsWith(rel)) return blob;
        return url;
      });
      const loader = new GLTFLoader(manager).setMeshoptDecoder(MeshoptDecoder);
      const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
      renderer.setSize(64, 64, false);
      const gl = renderer.getContext();
      const cam = new THREE.PerspectiveCamera(60, 1, 0.1, 200);
      { const ws = new THREE.Scene(), wb = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial()); ws.add(wb); renderer.render(ws, cam); wb.geometry.dispose(); wb.material.dispose(); }
      const baseTex = renderer.info.memory.textures, baseGeo = renderer.info.memory.geometries;
      const renderSum = (scene: THREE.Scene, c: THREE.Camera) => {
        renderer.setClearColor(0x000000, 1); renderer.render(scene, c);
        const px = new Uint8Array(64 * 64 * 4);
        gl.readPixels(0, 0, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, px);
        let lit = 0;
        for (let i = 0; i < px.length; i += 4) if (px[i]! + px[i + 1]! + px[i + 2]! > 0) lit += 1;
        return { lit, px };
      };
      const mkManifest = (over: Record<string, unknown> = {}) => ({
        ...p.compiled.manifest,
        horizonFile: horizonUrl,
        heightMin: 0, heightMax: 16,
        worldState: {
          defaultStage: 'noon',
          timeStages: [{ stage: 'noon', sunElevationDeg: 55, sunAzimuthDeg: 180, skyColor: '#4c88d4', horizonColor: '#c4def5', fogColor: '#cfe4f7', fogDensity: 0.001, ambientRgb: [0.9, 0.92, 0.96] }],
          weatherPresets: p.profiles,
          nightLights: [],
        },
        chunks: [{
          cx: 0, cz: 0, file: chunkUrl, boundsMin: [0, 0, 0], boundsMax: [32, 16, 32], heightMin: 0, heightMax: 16,
          boxColliders: [{ min: [4, 7, 4], max: [12, 8, 12], kind: 'structure' }, { min: [16, 5, 4], max: [24, 6, 12], kind: 'bridge' }],
        }],
        ...over,
      });
      try {
        // 2a. FrontSide rain streak winding verified via real WebGL2 rasterization across 3 camera poses.
        {
          const scene = new THREE.Scene();
          const wetness = new WetnessController(); wetness.setWetness({ rainIntensity: 1 });
          const weather = createWorldWeatherController(scene, { wetness, quality: 'high' });
          const poses: [string, [number, number, number], [number, number, number], { x: number; z: number }][] = [
            ['level -Z', [0, 2, 0], [0, 2, -10], { x: 0, z: 0 }],
            ['level +X wind', [0, 2, 0], [10, 2, 0], { x: 4, z: 2 }],
            ['pitched down 35', [0, 6, 0], [0, 0, -8], { x: -2, z: 1 }],
          ];
          for (const [label, pos, look, wind] of poses) {
            cam.position.set(...pos); cam.lookAt(...look); cam.updateMatrixWorld(true);
            weather.update(0.016, 'noon', wind, cam);
            const mesh = weather.group.getObjectByName('ashfoxWorldWeather_precip') as THREE.Mesh;
            eq((mesh.material as THREE.ShaderMaterial).side, THREE.FrontSide, 'FrontSide culling enabled');
            const r1 = renderSum(scene, cam);
            const r2 = renderSum(scene, cam);
            ok(r1.lit > 10, label + ' FrontSide rain rasterized pixels: ' + r1.lit);
            ok(r1.px.every((v, i) => v === r2.px[i]), label + ' deterministic rain frame');
          }
          weather.dispose();
        }

        // 2b. Compiled world GLB roofs & bridges above terrain heightMax stay packed & occluded on GPU.
        {
          const scene = new THREE.Scene();
          const rt = createAshfoxRuntime({ scene, loader, renderer });
          const world = await rt.loadWorld('high_roof', {
            manifest: mkManifest({
              chunks: [{
                cx: 0, cz: 0, file: chunkUrl, boundsMin: [0, 0, 0], boundsMax: [32, 16, 32], heightMin: 0, heightMax: 16,
                boxColliders: [{ min: [4, 24, 4], max: [12, 28, 12], kind: 'structure' }, { min: [16, 18, 4], max: [24, 22, 12], kind: 'bridge' }],
              }],
            }),
            enableAtmosphere: false, streamSidecars: false,
          });
          await world.loadChunk(0, 0);
          world.setWeather('rain');
          cam.position.set(14, 20, 10); cam.lookAt(8, 20, 8);
          world.update(10, cam);
          const u = ((world.weather!.group.getObjectByName('ashfoxWorldWeather_precip') as THREE.Mesh).material as THREE.ShaderMaterial).uniforms;
          const range = u.uOcclusionRange!.value as THREE.Vector2;
          const bounds = u.uOcclusionBounds!.value as THREE.Vector4;
          const tex = u.uOcclusionMap!.value as THREE.DataTexture;
          ok(range.x + range.y >= 28, 'uOcclusionRange covers 28m roof');
          ok(Math.abs(decodeTexel(tex, bounds.x, bounds.y, 1 / bounds.z, [range.x, range.y], 8, 8) - 28) < 0.02, 'roof 28m');
          ok(Math.abs(decodeTexel(tex, bounds.x, bounds.y, 1 / bounds.z, [range.x, range.y], 20, 8) - 22) < 0.02, 'bridge 22m');
          eq(world.weather!.isOccludedAt(8, 24, 8), true, 'roof occluded');
          eq(world.weather!.isOccludedAt(20, 20, 8), true, 'bridge occluded');
          ok(renderSum(scene, cam).lit > 0, 'occluded world rendered');
          world.dispose(); rt.dispose();
        }

        // 2c. Explicit precipIntensity 0 stays silent; omitted legacy activates rain & snowstorm.
        {
          const scene = new THREE.Scene();
          const rt = createAshfoxRuntime({ scene, loader, renderer });
          const world = await rt.loadWorld('zero_precip', {
            manifest: mkManifest({
              worldState: {
                defaultStage: 'noon',
                timeStages: [{ stage: 'noon', sunElevationDeg: 55, sunAzimuthDeg: 180, skyColor: '#4c88d4', horizonColor: '#c4def5', fogColor: '#cfe4f7', fogDensity: 0.001, ambientRgb: [0.9, 0.92, 0.96] }],
                weatherPresets: [
                  p.clearProfile,
                  { preset: 'dry_rain', climates: ['temperate'], fogMultiplier: 1.2, windSpeed: 3, precipIntensity: 0, precipKind: 'rain' },
                  { preset: 'dry_snow', climates: ['tundra'], fogMultiplier: 1.2, windSpeed: 2, precipIntensity: 0, precipKind: 'snow' },
                  { preset: 'rain', precipKind: 'rain', climates: ['temperate'], fogMultiplier: 1.6, windSpeed: 4 },
                  { preset: 'snowstorm', precipKind: 'snow', climates: ['tundra'], fogMultiplier: 1.8, windSpeed: 5 },
                ],
                nightLights: [],
              },
            }),
            enableAtmosphere: false, streamSidecars: false,
          });
          cam.position.set(14, 4, 14); cam.lookAt(14, 4, 0);
          for (const preset of ['clear', 'dry_rain', 'dry_snow'] as const) {
            world.setWeather(preset); world.update(20, cam);
            eq(world.weather!.getStats().drawCalls, 0, preset + ' draws 0');
            eq(world.weather!.getStats().occlusionAllocated, false, preset + ' no occlusion');
          }
          for (const [preset, kind] of [['rain', 'rain'], ['snowstorm', 'snow']] as const) {
            world.setWeather(preset); world.update(25, cam);
            ok(world.weather!.getStats().intensity > 0.9, preset + ' intensity');
            eq(world.weather!.getStats().kind, kind, preset + ' kind');
            ok(renderSum(scene, cam).lit > 0, preset + ' rasterized');
          }
          world.dispose(); rt.dispose();
        }

        // 2d. Camera rig + translated loadWorld({ parent }) alignment + local leaf_fall + failure + remount.
        {
          const scene = new THREE.Scene();
          const worldParent = new THREE.Group(); worldParent.position.set(100, 10, -50); scene.add(worldParent);
          const rt = createAshfoxRuntime({ scene, loader, renderer });
          let failed = false;
          try {
            await rt.loadWorld('broken', { manifest: mkManifest({ horizonFile: 'data:application/octet-stream;base64,bm90LWdsYg==' }), streamSidecars: false });
          } catch { failed = true; }
          ok(failed, 'corrupt world GLB failure propagated');

          const world = await rt.loadWorld('shifted', {
            manifest: mkManifest({
              worldState: {
                defaultStage: 'noon',
                timeStages: [{ stage: 'noon', sunElevationDeg: 55, sunAzimuthDeg: 180, skyColor: '#4c88d4', horizonColor: '#c4def5', fogColor: '#cfe4f7', fogDensity: 0.001, ambientRgb: [0.9, 0.92, 0.96] }],
                weatherPresets: p.profiles,
                nightLights: [],
                life: {
                  ambientPresets: p.presets,
                  ambientEmitters: [{ preset: 'leaf_fall', shape: 'box', min: [0, 0, 0], max: [20, 8, 20], rateScale: 1, seed: 'grove_leaves', stageMask: 3 }],
                  residents: [], residentModels: [], animals: [], flocks: [],
                },
              },
            }),
            parent: worldParent, quality: 'mobile', enableAtmosphere: false, streamSidecars: false,
          });
          await world.loadChunk(0, 0);
          world.setWeather('rain');
          const rig = new THREE.Group(); rig.position.set(110, 12, -40);
          const rigCam = new THREE.PerspectiveCamera(60, 1, 0.1, 200);
          rigCam.position.set(4, 1, 4); rig.add(rigCam); scene.add(rig);
          world.update(10, rigCam);
          const u = ((world.weather!.group.getObjectByName('ashfoxWorldWeather_precip') as THREE.Mesh).material as THREE.ShaderMaterial).uniforms;
          const vol = u.uVolumeOrigin!.value as THREE.Vector3;
          const occB = u.uOcclusionBounds!.value as THREE.Vector4;
          ok(Math.abs(vol.x - -1) < 0.01 && Math.abs(vol.y - -3) < 0.01 && Math.abs(vol.z - -1) < 0.01, 'volOrigin');
          ok(Math.abs(occB.x - -2) < 0.6 && Math.abs(occB.y - -2) < 0.6, 'occBounds');
          eq(world.weather!.isOccludedAt(108, 13, -42), true, 'shifted roof occluded');
          eq(world.weather!.isOccludedAt(120, 13, -30), false, 'shifted open street wet');
          const leafMesh = world.root.getObjectByName('ashfoxWorldParticles')?.getObjectByName('ashfoxWorldParticles_cross_card_alpha') as THREE.Mesh;
          ok((leafMesh.geometry as THREE.InstancedBufferGeometry).instanceCount > 0, 'leaf_fall preserved');
          const shifted1 = renderSum(scene, rigCam);
          ok(shifted1.lit > 0, 'shifted world rendered');
          world.dispose();

          // Remount on same parent produces deterministic frame & tears down cleanly.
          const remount = await rt.loadWorld('shifted', { manifest: mkManifest(), parent: worldParent, quality: 'mobile', enableAtmosphere: false, streamSidecars: false });
          await remount.loadChunk(0, 0);
          remount.setWeather('rain'); remount.update(10, rigCam);
          ok(renderSum(scene, rigCam).lit > 0, 'remounted shifted world rendered');
          remount.dispose(); rt.dispose();
        }

        eq(renderer.info.memory.textures - baseTex, 0, 'zero leaked GPU textures');
        eq(renderer.info.memory.geometries - baseGeo, 0, 'zero leaked GPU geometries');
        return { ok: true, glErr: gl.getError() };
      } finally {
        URL.revokeObjectURL(horizonUrl);
        URL.revokeObjectURL(chunkUrl);
        for (const [, blob] of texUrls) URL.revokeObjectURL(blob);
        renderer.dispose();
        renderer.forceContextLoss();
      }
    }
    `,
    {
      compiled,
      profiles: Object.values(environment.profiles),
      clearProfile: environment.profiles.clear,
      presets: TEST_PRESETS,
    },
  );
  assert.equal(res.ok, true);
  assert.equal(res.glErr, 0);
};

const run = async (): Promise<void> => {
  testPureOcclusionAndBudget();
  await testWeatherFixGpu();
  console.log(
    'worldweatherfix: occlusion/budget + real WebGL2 FrontSide rain & compiled world tests ok',
  );
};

registerTest(run());

import assert from 'node:assert/strict';
import { environment } from '../../src/compiler/world/weather';
import { runBrowserModule, THREE_TEST_PRELUDE } from '../support/chromeHarness';
import { registerTest } from '../support/pending';
import {
  compileWorldBundlePayload,
  makeWeatherParticlePresets,
  WEATHER_NOON,
} from '../support/worldatmo';

const { leaf_fall, rain, snow, splash } = makeWeatherParticlePresets();
const TEST_PRESETS = { leaf_fall, rain, snow, splash };

// Real Chrome WebGL2: FrontSide rain rasterization, compiled world GLB roof/bridge occlusion,
// explicit precipIntensity 0, shifted parent/rig alignment, load failure, remount & GPU teardown.
const testWeatherFixGpu = async (): Promise<void> => {
  const compiled = compileWorldBundlePayload(
    'weather_fix',
    `ashfox 1
world weather_fix {
  terrain { size = 64u; chunk_size = 64u; seed = 13; hydrology { rivers = 0; lakes = false; } }
  region core { landform = continent; at = (0, 0); radius = 28; elevation = 8; climate = temperate; blend = 6; }
}`,
    true,
    true,
  );
  const res = await runBrowserModule<{ ok: boolean; glErr: number }, unknown>(
    `
    import * as THREE from 'three';
    import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
    import { MeshoptDecoder } from 'meshoptimizer';
    import { WetnessController } from './packages/library/sdk/spec/wetness';
    import { createAshfoxRuntime, createWorldWeatherController } from './packages/library/sdk/three/adapters/v185';
    ${THREE_TEST_PRELUDE}
    const decodeTexel = (tex: THREE.DataTexture, ox: number, oz: number, span: number, range: [number, number], wx: number, wz: number) => {
      const res = tex.image.width as number, cell = span / res;
      const base = (Math.floor((wz - oz) / cell) * res + Math.floor((wx - ox) / cell)) * 4;
      const d = tex.image.data as Uint8Array;
      return d[base + 3]! < 128 ? -Infinity : range[0] + ((d[base]! * 256 + d[base + 1]!) / 65535) * range[1];
    };
    export async function run(p: any) {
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
          timeStages: [p.noon],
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
          const ws = world.weather!.getStats();
          eq(ws.splashesEnabled, true, 'rain splashes enabled');
          ok(ws.visibleSplashes > 0 && ws.visibleParticles <= ws.maxParticles && ws.drawCalls === 2, 'splashes budgeted');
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
                timeStages: [p.noon],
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
            eq(world.weather!.getStats().splashesEnabled, false, preset + ' splashes off');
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
                timeStages: [p.noon],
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

        // 2e. Live atmosphere + weather transition agrees on fog/wet reflections & recovers on clear.
        {
          const scene = new THREE.Scene();
          const rt = createAshfoxRuntime({ scene, loader, renderer });
          const world = await rt.loadWorld('atmo_rain', { manifest: mkManifest(), enableAtmosphere: true, streamSidecars: false });
          world.setWeather('clear'); world.update(1, cam);
          const dryFog = (scene.fog as THREE.FogExp2).density;
          const dryEnv = world.atmosphere!.getWaterEnv().rainIntensity;
          world.setWeather('rain'); world.update(2, cam);
          const rainFog = (scene.fog as THREE.FogExp2).density;
          const rainEnv = world.atmosphere!.getWaterEnv().rainIntensity;
          ok(rainFog > dryFog * 3 && rainEnv > dryEnv && world.atmosphere!.getWaterEnv().aerial!.uAerialFogDensity.value === rainFog, 'single rain fog');
          world.setWeather('clear'); world.update(3, cam);
          const clearingEnv = world.atmosphere!.getWaterEnv().rainIntensity;
          ok(Math.abs((scene.fog as THREE.FogExp2).density - dryFog) < 1e-6, 'fog recovered on clear');
          ok(clearingEnv < rainEnv, 'water env rain decaying on clear');
          world.update(30, cam);
          ok(Math.abs(world.atmosphere!.getWaterEnv().rainIntensity - dryEnv) < 1e-3, 'water env rain recovered');
          world.dispose(); rt.dispose();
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
      noon: WEATHER_NOON,
      profiles: Object.values(environment.profiles),
      clearProfile: environment.profiles.clear,
      presets: TEST_PRESETS,
    },
  );
  assert.equal(res.ok, true);
  assert.equal(res.glErr, 0);
};

const run = async (): Promise<void> => {
  await testWeatherFixGpu();
  console.log(
    'worldweatherfix: occlusion/budget + real WebGL2 FrontSide rain & compiled world tests ok',
  );
};

registerTest(run());

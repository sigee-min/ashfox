import assert from 'node:assert/strict';
import { generateAllRuntimeSdks } from '../../src';
import { environment } from '../../../../packages/library/sdk/spec/ambient';
import {
  checkWorldWeather,
  WORLD_WEATHER_RESPONSE_WIRE,
} from '../../../../packages/library/sdk/spec/ambientWire';
import {
  LOOK_CLOUDS_WIRE,
  LOOK_WEATHER_WIRE,
} from '../../../../packages/library/sdk/spec/lookWire';
import { WetnessController } from '../../../../packages/library/sdk/spec/wetness';
import {
  GOLDEN,
  NIGHT,
  NOON,
  baseAtmosphere,
  compileWorldBundlePayload,
  testCamera,
} from '../support/worldatmo';
import {
  emitGlslCore,
  probeSwitch,
  runBrowserModule,
  runWebgl2Probes,
  THREE_TEST_PRELUDE,
} from '../support/chromeHarness';
import { registerTest } from '../support/pending';

const run = async (): Promise<void> => {
  const sdks = generateAllRuntimeSdks(['world.alpine']);
  const threeTs = sdks.three[0]!.content;
  const godotGd = sdks.godot.find((f) => f.fileName === 'ashfox_runtime.gd')!.content;
  const unityCs = sdks.unity.find((f) => f.fileName === 'AshfoxRuntime.cs')!.content;

  // Real Chrome WebGL2: compiled world GLB via GLTFLoader, atmosphere lifecycle, rendered
  // frames, real GPU PMREM bake invalidation, load failure, remount & GPU teardown.
  const compiled = compileWorldBundlePayload(
    'atmo_probe',
    `ashfox 1
world atmo_probe {
  terrain { size = 64u; chunk_size = 64u; seed = 7; edge = ocean; hydrology { rivers = 0; lakes = false; } }
  region peak { landform = ridged_spire; at = (0, 0); radius = 24; elevation = 24; climate = tundra; blend = 6; }
  region basin { landform = continent; at = (0, 0); radius = 44; elevation = 4; climate = temperate; blend = 0; }
}`,
  );
  const gpu = await runBrowserModule<{ readonly ok: boolean; readonly glErr: number }, unknown>(
    `
    import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
    import { MeshoptDecoder } from 'meshoptimizer';
    ${threeTs}
    ${THREE_TEST_PRELUDE}
    export async function run(p: any) {
      const { GOLDEN, NIGHT, NOON, atmosphere, compiled, cams } = p;
      await MeshoptDecoder.ready;
      const gltfLoader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
      const horizonUrl = b64Blob(compiled.horizonB64, 'model/gltf-binary');
      const chunkUrl = b64Blob(compiled.chunkB64, 'model/gltf-binary');
      const worldManifest = {
        ...compiled.manifest,
        horizonFile: horizonUrl,
        chunks: [],
        worldState: { ...compiled.manifest.worldState, defaultStage: 'noon', timeStages: [NOON, GOLDEN, NIGHT], weatherPresets: [] },
      };
      const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
      renderer.setSize(32, 32, false);
      const gl = renderer.getContext();
      const readFrame = (scene: THREE.Scene, cam: THREE.Camera) => {
        renderer.render(scene, cam);
        const px = new Uint8Array(32 * 32 * 4);
        gl.readPixels(0, 0, 32, 32, gl.RGBA, gl.UNSIGNED_BYTE, px);
        let r = 0, g = 0, b = 0;
        for (let i = 0; i < px.length; i += 4) { r += px[i]!; g += px[i + 1]!; b += px[i + 2]!; }
        return { px, mean: [r / 1024, g / 1024, b / 1024] as const };
      };
      const samePixels = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);
      try {
        // 2a. Attach / enable / render / disable / dispose restores scene state & day/night pixels.
        {
          const gltf = await gltfLoader.loadAsync(chunkUrl);
          const scene = new THREE.Scene();
          const root = gltf.scene;
          root.userData.worldMeta = { size: 64, worldState: { defaultStage: 'golden_hour', timeStages: [GOLDEN, NIGHT] } };
          scene.add(root);
          let terrainMat: THREE.MeshStandardMaterial | undefined;
          root.traverse((o) => {
            const m = (o as THREE.Mesh).isMesh ? ((o as THREE.Mesh).material as THREE.MeshStandardMaterial) : undefined;
            if (m?.isMeshStandardMaterial && m.name && !m.name.startsWith('world_water')) {
              terrainMat ??= m;
            }
          });
          ok(terrainMat, 'compiled chunk has terrain MeshStandardMaterial');
          const origBg = new THREE.Color('#123456'), origFog = new THREE.Fog('#abcdef', 1, 50), origEnv = new THREE.Texture();
          Object.assign(scene, { background: origBg, fog: origFog, environment: origEnv, environmentIntensity: 0.75 });
          const cam = new THREE.PerspectiveCamera(46, 1, 0.25, 4000);
          cam.position.set(0, 18, 36); cam.lookAt(0, 14, 0);
          renderer.shadowMap.enabled = true;
          const atmo = createAshfoxWorldAtmosphere(scene, renderer);
          atmo.attach(root, cam);
          eq(atmo.setEnabled(true), true, 'atmo enables');
          atmo.update(cam, 0.5);
          eq(scene.background, null, 'sky clears background');
          ok(scene.fog instanceof THREE.FogExp2 && scene.fog !== origFog, 'fog replaced');
          ok(atmo.getWaterEnv().aerial!.uAerialFogDensity.value > 0, 'aerial density > 0');
          eq(terrainMat!.defines?.USE_CSM, 1, 'CSM enabled on compiled terrain');
          const day1 = readFrame(scene, cam);
          const day2 = readFrame(scene, cam);
          ok(samePixels(day1.px, day2.px), 'deterministic sky+terrain frames');
          atmo.setStage(NIGHT, { bake: true });
          atmo.update(cam, 0.5);
          const nightFrame = readFrame(scene, cam);
          const dayLuma = day1.mean[0] + day1.mean[1] + day1.mean[2];
          const nightLuma = nightFrame.mean[0] + nightFrame.mean[1] + nightFrame.mean[2];
          ok(dayLuma > nightLuma + 40, 'golden day frame brighter than night: ' + dayLuma + ' vs ' + nightLuma);
          atmo.setEnabled(false);
          eq(scene.background, origBg, 'bg'); eq(scene.fog, origFog, 'fog');
          eq(scene.environment, origEnv, 'env'); eq(scene.environmentIntensity, 0.75, 'envI');
          atmo.setEnabled(true);
          atmo.dispose();
          eq(scene.background, origBg, 'bg dispose'); eq(scene.fog, origFog, 'fog dispose');

          renderer.shadowMap.enabled = false;
          const noShadow = createAshfoxWorldAtmosphere(scene, renderer);
          noShadow.attach(root, cam);
          const sun = scene.getObjectByName('ashfoxWorldSunLight') as THREE.DirectionalLight | undefined;
          ok(sun?.isDirectionalLight && !sun.castShadow && sun.intensity > 0, 'unshadowed sun');
          noShadow.dispose();
          eq(scene.getObjectByName('ashfoxWorldSunLight'), undefined, 'unshadowed sun disposed');
          root.traverse((o) => {
            if (!(o as THREE.Mesh).isMesh) return;
            (o as THREE.Mesh).geometry.dispose();
            for (const m of Array.isArray((o as THREE.Mesh).material) ? (o as THREE.Mesh).material as THREE.Material[] : [(o as THREE.Mesh).material as THREE.Material]) {
              for (const v of Object.values(m)) if (v instanceof THREE.Texture) v.dispose();
              m.dispose();
            }
          });
          origEnv.dispose();
        }

        // 2b. Night fill scaling across shadowed/unshadowed & nightFillRatio.
        const readFill = (s: THREE.Scene, n: number) => {
          const hemi = s.getObjectByName('ashfoxWorldSkyFill') as THREE.HemisphereLight;
          const keys: number[] = [];
          s.traverse((o) => { if ((o as THREE.DirectionalLight).isDirectionalLight) keys.push((o as THREE.DirectionalLight).intensity); });
          eq(keys.length, n, 'directional key count');
          return { hemi: hemi.intensity, keys, env: s.environmentIntensity };
        };
        for (const shadowed of [true, false]) {
          for (const ratio of [WORLD_ATMO_TUNING.nightFillRatio, 0]) {
            renderer.shadowMap.enabled = shadowed;
            const scene = new THREE.Scene();
            const root = new THREE.Group();
            root.userData.worldMeta = { size: 64, worldState: { defaultStage: 'noon', timeStages: [NOON, NIGHT] } };
            scene.add(root);
            const atmo = createAshfoxWorldAtmosphere(scene, renderer, { tuning: { ...WORLD_ATMO_TUNING, nightFillRatio: ratio } });
            atmo.attach(root, new THREE.PerspectiveCamera(46, 1.6, 0.25, 4000));
            eq(atmo.setEnabled(true), true, 'nightFill enable');
            const count = shadowed ? LOOK_QUALITY_TIERS.balanced.csmCascades : 1;
            const day = readFill(scene, count);
            ok(day.hemi > 0 && day.keys.every((k) => k > 0), 'day fill > 0');
            atmo.setStage(NIGHT);
            const night = readFill(scene, count);
            ok(night.hemi <= day.hemi * ratio && night.keys.every((k, i) => k <= day.keys[i]! * ratio), 'night within ratio');
            ok(Math.abs(night.env - day.env * (night.keys[0]! / day.keys[0]!)) < 1e-6, 'night env follows sun');
            if (ratio > 0) ok(night.hemi > 0 && night.keys.every((k) => k > 0), 'nonzero night fill');
            eq(atmo.resetStage(), true, 'resetStage');
            ok(Math.abs(readFill(scene, count).hemi - day.hemi) < 1e-6, 'reset restores hemi');
            atmo.dispose();
          }
        }

        // 2c. Cloud layers per tier + real GPU PMREM bake identity & invalidation.
        for (const [quality, layers] of [['mobile', 1], ['balanced', 2], ['high', 2], ['ultra', 3]] as const) {
          const scene = new THREE.Scene();
          const atmo = createAshfoxWorldAtmosphere(scene, undefined, { quality });
          eq(((scene.getObjectByName('ashfoxWorldSky') as THREE.Mesh).material as THREE.ShaderMaterial).uniforms.uCloudLayers?.value, layers, quality);
          atmo.dispose();
        }
        {
          renderer.shadowMap.enabled = false;
          const scene = new THREE.Scene();
          const root = new THREE.Group();
          root.userData.worldMeta = { size: 64, seaLevel: 12, worldState: { defaultStage: 'noon', timeStages: [NOON, NIGHT] }, atmosphere };
          const mist = resolveWorldAtmoStage(root.userData.worldMeta.worldState, 'noon', WORLD_ATMO_TUNING, atmosphere);
          eq(mist.valleyMistAltitude, 18, 'valleyMistAltitude');
          ok(Math.abs(mist.valleyMistDensity - 0.28 * 0.004) < 1e-9, 'valleyMistDensity');
          scene.add(root);
          const cam = new THREE.PerspectiveCamera(46, 1.6, 0.25, 4000);
          const atmo = createAshfoxWorldAtmosphere(scene, renderer, { quality: 'ultra' });
          atmo.attach(root, cam);
          atmo.setEnabled(true);
          const u = ((scene.getObjectByName('ashfoxWorldSky') as THREE.Mesh).material as THREE.ShaderMaterial).uniforms;
          eq(u.uCloudLayers?.value, 3, 'ultra'); eq(u.uCloudCover?.value, 0.58, 'cover');
          eq(u.uCloudAltitude?.value, 340, 'alt'); eq(u.uMieHalo?.value, 0.42, 'mie'); eq(u.uAlpenglow?.value, 0.75, 'alpen');
          const env1 = scene.environment;
          ok(env1 instanceof THREE.Texture, 'PMREM baked');
          const lut1 = u.uSkyLut?.value;
          eq(u.uHasSkyLut?.value, 1, 'sky LUT active');
          ok(lut1 instanceof THREE.Texture, 'sky LUT baked');
          atmo.update(cam, 0.016); atmo.update(cam, 0.016);
          eq(scene.environment, env1, 'no per-frame rebake');
          eq(u.uSkyLut?.value, lut1, 'no per-frame sky LUT rebake');
          atmo.setStage(NIGHT, { bake: true });
          const env2 = scene.environment;
          ok(env2 instanceof THREE.Texture && env2 !== env1, 'stage change rebakes');
          eq(u.uSkyLut?.value, lut1, 'sky LUT reuses render target texture');
          atmo.setStage(NIGHT, { bake: true });
          eq(scene.environment, env2, 'same stage skips rebake');
          const palette = { ...NIGHT, skyColor: '#223344', horizonColor: '#445566', fogColor: '#667788' };
          atmo.setStage(palette, { bake: true });
          const env3 = scene.environment;
          ok(env3 instanceof THREE.Texture && env3 !== env2, 'palette change rebakes');
          atmo.setStage(palette, { bake: true, weatherMultiplier: 2 });
          eq(scene.environment, env3, 'weatherMultiplier skips sky rebake');
          atmosphere.clouds.altitude = 500;
          atmo.setStage(palette, { bake: true });
          ok(scene.environment instanceof THREE.Texture && scene.environment !== env3, 'cloud altitude rebakes');
          atmo.dispose();
        }

        // 2d. Compiled world GLB runtime intent, load failure propagation, remount & GPU teardown.
        {
          renderer.shadowMap.enabled = false;
          const baseTex = renderer.info.memory.textures;
          const baseGeo = renderer.info.memory.geometries;
          const rtScene = new THREE.Scene();
          const rt = createAshfoxRuntime({
            scene: rtScene, loader: gltfLoader, renderer, manifest: { name: 'test', assets: [] },
          });
          let loadFailed = false;
          try {
            await rt.loadWorld('broken_world', {
              manifest: { ...worldManifest, horizonFile: 'data:application/octet-stream;base64,bm90LWdsYg==' },
              streamSidecars: false,
            });
          } catch { loadFailed = true; }
          ok(loadFailed, 'corrupt world GLB failure propagates');
          eq(rtScene.children.length, 0, 'failed world load leaves empty scene');

          const lens = new THREE.PerspectiveCamera();
          const unattached = await rt.loadWorld('atmo_probe', { camera: lens, manifest: worldManifest, enableAtmosphere: false, streamSidecars: false });
          eq(unattached.atmosphere, undefined, 'unattached');
          for (const camSpec of cams) { unattached.setCamera(camSpec); eq(lens.fov, camSpec.fov, 'fov'); }
          for (const tier of ['mobile', 'high', 'mobile'] as const) {
            unattached.setQuality(tier);
            eq(unattached.atmosphere, undefined, 'no atmo');
            const lights = rtScene.getObjectsByProperty('isPointLight', true);
            eq(lights.length, 0, 'point lights fixed at min(budget, totalLights)=0');
            unattached.setQuality(tier);
            eq(rtScene.getObjectsByProperty('isPointLight', true).length, 0, 'stays zero lights');
          }
          let threw = false;
          try { unattached.setQuality('constructor' as never); } catch (e) { threw = /Invalid quality/.test(String(e)); }
          ok(threw, 'rejects invalid quality');
          unattached.dispose(); unattached.setQuality('high'); unattached.dispose();
          eq(rtScene.children.length, 0, 'dispose empties scene');

          const attached = await rt.loadWorld('atmo_probe', { camera: lens, manifest: worldManifest, quality: 'high', streamSidecars: false });
          lens.position.set(0, 18, 36); lens.lookAt(0, 6, 0);
          attached.update(0.016, lens);
          const f1 = readFrame(rtScene, lens);
          for (const [tier, atmoOn] of [['high', true], ['mobile', true], ['high', false], ['mobile', false]] as const) {
            attached.atmosphere!.setEnabled(atmoOn);
            attached.setQuality(tier);
            eq(attached.atmosphere?.isAttached(), true, 'attached');
            eq(attached.atmosphere?.isActive(), atmoOn, 'atmoOn');
            let waterMeshes = 0;
            rtScene.traverse((o) => {
              const m = o as THREE.Mesh;
              if (!m.isMesh || !(m.material instanceof THREE.ShaderMaterial) || !m.material.uniforms?.uWaterCausticOctaves) return;
              waterMeshes += 1;
              const u = m.material.uniforms;
              ok(u.uRippleMap?.value instanceof THREE.Texture, 'compiled water rippleMap');
              eq(u.uHasRippleMap?.value, 1, 'hasRipple');
              eq(u.uWaterCausticOctaves?.value, LOOK_QUALITY_TIERS[tier].waterCausticOctaves, 'caustics');
            });
            ok(waterMeshes > 0, 'compiled world water bound');
          }
          attached.atmosphere!.detach();
          attached.setQuality('high');
          eq(attached.atmosphere, undefined, 'detached');
          attached.dispose();

          // Remount after dispose reproduces identical frame & tears down cleanly.
          const remounted = await rt.loadWorld('atmo_probe', { camera: lens, manifest: worldManifest, quality: 'high', streamSidecars: false });
          remounted.update(0.016, lens);
          const f2 = readFrame(rtScene, lens);
          ok(samePixels(f1.px, f2.px), 'remounted world renders deterministic frame');
          remounted.dispose();
          rt.dispose();
          eq(rtScene.children.length, 0, 'remount dispose empties scene');
          eq(renderer.info.memory.textures - baseTex, 0, 'zero leaked textures');
          eq(renderer.info.memory.geometries - baseGeo, 0, 'zero leaked geometries');
        }

        // 2e. Single-pass fogHorizonMix across attach, setStage, resetStage & update.
        {
          renderer.shadowMap.enabled = false;
          const baseTex = renderer.info.memory.textures;
          const baseGeo = renderer.info.memory.geometries;
          const fogCases = [
            { label: 'unequal', fogColor: '#204060', horizonColor: '#e0d0c0', mix: 0.32, expectedHex: '#5d6e7f' },
            { label: 'equal', fogColor: '#cfe4f7', horizonColor: '#cfe4f7', mix: 0.32, expectedHex: '#cfe4f7' },
          ];
          const mixHex = (a: string, b: string, t: number) => {
            const p = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
            const [pa, pb] = [p(a), p(b)];
            return (
              '#' +
              [0, 1, 2]
                .map((i) => Math.round(pa[i]! + (pb[i]! - pa[i]!) * t).toString(16).padStart(2, '0'))
                .join('')
            );
          };
          const sameColor = (a: THREE.Color, b: THREE.Color) =>
            Math.abs(a.r - b.r) < 1e-6 && Math.abs(a.g - b.g) < 1e-6 && Math.abs(a.b - b.b) < 1e-6;
          for (const tc of fogCases) {
            const rawStage = { ...NOON, fogColor: tc.fogColor, horizonColor: tc.horizonColor };
            const expectedHex = mixHex(tc.fogColor, tc.horizonColor, tc.mix);
            eq(expectedHex, tc.expectedHex, tc.label + ' single-mix hex');
            const expected = new THREE.Color(expectedHex);
            const altExpected = new THREE.Color(mixHex(NIGHT.fogColor, NIGHT.horizonColor, tc.mix));
            const scene = new THREE.Scene();
            const root = new THREE.Group();
            root.userData.worldMeta = {
              size: 64,
              worldState: { defaultStage: 'noon', timeStages: [rawStage, NIGHT] },
            };
            scene.add(root);
            const cam = new THREE.PerspectiveCamera(46, 1.6, 0.25, 4000);
            const atmo = createAshfoxWorldAtmosphere(scene, renderer, {
              tuning: { ...WORLD_ATMO_TUNING, fogHorizonMix: tc.mix },
            });
            const clearOut = new THREE.Color();
            const skyU = (
              (scene.getObjectByName('ashfoxWorldSky') as THREE.Mesh).material as THREE.ShaderMaterial
            ).uniforms;
            const check = (step: string, want: THREE.Color) => {
              const fog = scene.fog as THREE.FogExp2;
              ok(fog instanceof THREE.FogExp2, tc.label + ' ' + step + ' fog');
              renderer.getClearColor(clearOut);
              ok(
                sameColor(fog.color, want),
                tc.label + ' ' + step + ' fog=#' + fog.color.getHexString() + ' want=#' + want.getHexString(),
              );
              ok(
                sameColor(clearOut, want),
                tc.label + ' ' + step + ' clear=#' + clearOut.getHexString() + ' want=#' + want.getHexString(),
              );
              ok(sameColor(skyU.uHaze!.value as THREE.Color, want), tc.label + ' ' + step + ' uHaze');
              ok(sameColor(fog.color, clearOut), tc.label + ' ' + step + ' fog===clear');
            };
            atmo.attach(root, cam);
            eq(atmo.setEnabled(true), true, tc.label + ' enable');
            check('attach', expected);
            atmo.update(cam, 0.016);
            check('attach+update', expected);
            atmo.setStage(NIGHT, { bake: true });
            check('setStage(NIGHT)', altExpected);
            atmo.setStage(rawStage, { bake: true });
            check('setStage(raw)', expected);
            atmo.update(cam, 0.016);
            check('setStage(raw)+update', expected);
            atmo.setStage(NIGHT, { bake: true });
            eq(atmo.resetStage(), true, tc.label + ' reset1');
            check('reset1', expected);
            atmo.update(cam, 0.016);
            check('reset1+update', expected);
            eq(atmo.resetStage(), true, tc.label + ' reset2');
            check('reset2', expected);
            atmo.dispose();
            eq(scene.fog, null, tc.label + ' dispose clears fog');
            eq(scene.children.length, 1, tc.label + ' dispose leaves only root');
          }
          eq(renderer.info.memory.textures - baseTex, 0, 'fog case zero leaked textures');
          eq(renderer.info.memory.geometries - baseGeo, 0, 'fog case zero leaked geometries');
        }
        return { ok: true, glErr: gl.getError() };
      } finally {
        URL.revokeObjectURL(horizonUrl);
        URL.revokeObjectURL(chunkUrl);
        renderer.dispose();
        renderer.forceContextLoss();
      }
    }
  `,
    {
      GOLDEN,
      NIGHT,
      NOON,
      atmosphere: baseAtmosphere({
        alpenglow: 0.75,
        mieHalo: 0.42,
        clouds: { coverage: 0.58, altitude: 340, density: 1.8, contrast: 1.4 },
        valleyMist: { altitude: 18, density: 0.28 },
        weather: { rain: 0.6, wetness: 0.8, puddleLevel: 0.5, rippleRate: 2.4 },
      }),
      compiled,
      cams: [testCamera(0, { fov: 33 }).camera, testCamera(0, { fov: 70 }).camera],
    },
  );
  assert.equal(gpu.ok, true);
  assert.equal(gpu.glErr, 0, 'zero WebGL2 errors in sdkatmo');

  // Physical clouds/fog/weather DSL lowering, rename invariance, invalid diagnostics & strict response schema.
  const phys = (n: string, b: string) =>
    compileWorldBundlePayload(
      n,
      `ashfox 1\nworld ${n} {\n  terrain { size = 64u; chunk_size = 64u; seed = 7; edge = ocean; hydrology { rivers = 0; lakes = false; } }\n  look { preset = sunlit_voxel; ${b} }\n  region core { landform = continent; at = (0, 0); radius = 28; elevation = 4; climate = temperate; blend = 2; }\n}`,
      false,
    );
  const body =
    'clouds { altitude = 180; coverage = 0.72; density = 1.6; contrast = 1.35; } fog { density = 0.0025; height_falloff = 0.02; } weather { rain = 0.5; wetness = 0.8; puddle_level = 0.6; ripple_rate = 0; }';
  const aAtmo = (phys('phys_a', body).manifest as { atmosphere: Record<string, unknown> })
    .atmosphere;
  assert.deepEqual(aAtmo, (phys('renamed_b', body).manifest as { atmosphere: unknown }).atmosphere);
  assert.deepEqual(aAtmo.clouds, { altitude: 180, coverage: 0.72, density: 1.6, contrast: 1.35 });
  assert.deepEqual([aAtmo.fogDensity, aAtmo.fogHeightFalloff], [0.0025, 0.02]);
  assert.deepEqual(aAtmo.weather, { rain: 0.5, wetness: 0.8, puddleLevel: 0.6, rippleRate: 0 });
  for (const bad of [
    'clouds { density = -1; }',
    'clouds { contrast = -0.1; }',
    'fog { height_falloff = -0.01; }',
    'weather { ripple_rate = -1; }',
    'weather { puddle_level = 1.2; }',
    'fog_density = 0.002; fog { density = 0.002; }',
  ])
    assert.throws(() => phys('bad_look', bad));
  const w = new WetnessController();
  w.setWetness({ rainIntensity: 0.9, surfaceWetness: 0.9, puddleCoverage: 0.7, rippleRate: 0 });
  w.update(2);
  assert.deepEqual([w.getRippleRate(), w.getRippleTime()], [0, 0]);
  w.setWetness({ rainIntensity: 0, surfaceWetness: 0.8, puddleCoverage: 0.6 });
  assert.deepEqual([w.getState().surfaceWetness, w.getState().puddleCoverage], [0.8, 0.6]);
  const chk = (r: Record<string, unknown>) =>
    checkWorldWeather({ weatherPresets: [{ preset: 'w', precipKind: 'none', response: r }] });
  chk({ wetness: 0, cloud: 0, impact: null, rain: 0, puddleLevel: 0, rippleRate: 0 });
  for (const r of [
    { wetness: 0, cloud: 0, impact: null, extra: 1 },
    { wetness: 0, cloud: 0, impact: null, rippleRate: -1 },
    { wetness: 0, cloud: 0, impact: null, puddleLevel: 1.5 },
  ])
    assert.throws(() => chk(r));
  const [rip] = await runWebgl2Probes([
    {
      label: 'ripple-rate-gate',
      glsl: emitGlslCore('noise', 'wetness', 'weather'),
      main: probeSwitch([
        'vec4(ashfoxWetRippleNormal(vec2(1.2, 3.4), 1.5, 0.8, vec2(9.0, 0.0)), 1.0)',
        'vec4(ashfoxWetRippleNormal(vec2(1.2, 3.4), 1.5, 0.0, vec2(9.0, 1.6)), 1.0)',
        'vec4(ashfoxWetRippleNormal(vec2(1.2, 3.4), 1.5, 0.8, vec2(9.0, 1.6)), 1.0)',
        'vec4(ashfoxWeatherOffset(vec4(0.1, 0.2, 0.3, 0.4), vec3(30.0, 20.0, 30.0), vec3(10.0, 10.0, 10.0), vec3(0.0, -14.0, 0.0), 5.0, 0.0), 1.0)',
      ]),
      count: 4,
    },
  ]);
  assert.deepEqual(rip![0]!.slice(0, 3), [0, 1, 0]);
  assert.deepEqual(rip![1]!.slice(0, 3), [0, 1, 0]);
  assert.ok(Math.abs(rip![2]![0]!) + Math.abs(rip![2]![2]!) > 1e-4);
  assert.ok(rip![3]!.slice(0, 3).every((v) => v >= 0 && v < 30));

  // Cross-engine weather/atmosphere wire schema, profile record & uniform parity.
  const ln = (s: string, q: string) => s.split('\n').find((l) => l.includes(q))!;
  assert.ok(!godotGd.includes('r.size() != 3') && !unityCs.includes('r.Count != 3'));
  for (const [gn, un, t] of [
    ['WEATHER_RESPONSE_FIELDS', 'WeatherResponseFields', WORLD_WEATHER_RESPONSE_WIRE],
    ['LOOK_WEATHER', 'Weather', LOOK_WEATHER_WIRE],
    ['LOOK_CLOUDS', 'Clouds', LOOK_CLOUDS_WIRE],
  ] as const) {
    const [gl, ul] = [ln(godotGd, `const ${gn} :=`), ln(unityCs, `[] ${un} =`)];
    for (const [k, r] of Object.entries(t)) {
      const ok = gl.includes(`"${k}":["${r.kind}",${r.required}]`);
      assert.ok(ok && ul.includes(`("${k}", "${r.kind}", ${r.required},`), `${gn}.${k}`);
    }
  }
  const gDef = JSON.parse(ln(godotGd, 'const WEATHER_DEFAULTS :=').split(':= ')[1]!);
  for (const p of Object.values(environment.profiles)) {
    const r = p.precipKind === 'rain' ? p.precipIntensity : 0;
    const w = `wetness = ${p.wetness}f, cloud = ${p.cloud}f, rain = ${r}f, puddleLevel = ${p.puddleLevel}f, rippleRate = ${p.rippleRate}f, hasRain = true, hasPuddleLevel = true, hasRippleRate = true, impact = ${JSON.stringify(p.impact)}`;
    assert.deepEqual(gDef[p.preset], p, p.preset);
    assert.ok(ln(unityCs, `["${p.preset}"] = new WeatherResponse`).includes(w), p.preset);
  }
  const pairs: readonly (readonly [string, string])[] = [
    ['uCloudDensity', '_CloudDensity'],
    ['uCloudContrast', '_CloudContrast'],
    ['fog_height_falloff', '_AshfoxFogHeightFalloff'],
    ['uAshfoxRippleRate', '_AshfoxRippleRate'],
    ['_wet_ripple_rate > 0.0', '_wetRippleRate > 0f'],
    ['sections.weather = LOOK_WEATHER', 'Nested("weather", Weather)'],
    ['if not WEATHER_RESPONSE_FIELDS.has(key) and key != "impact":', 'BindWeatherAndClouds'],
  ];
  for (const [g, u] of pairs) assert.ok(godotGd.includes(g) && unityCs.includes(u), u);
  assert.ok(
    ['hasRain', 'hasPuddleLevel', 'hasRippleRate', 'hasDensity', 'hasContrast'].every((k) =>
      unityCs.includes(k),
    ),
  );

  console.log(
    'sdkatmo: cross-engine parity + real WebGL2 compiled GLB atmosphere, PMREM & world intent verified',
  );
};

registerTest(run());

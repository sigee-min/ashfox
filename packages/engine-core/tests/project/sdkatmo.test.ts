import assert from 'node:assert/strict';
import { generateAllRuntimeSdks } from '../../src';
import { environment } from '../../../library/sdk/spec/ambient';
import {
  checkWorldWeather,
  WORLD_WEATHER_RESPONSE_WIRE,
} from '../../../library/sdk/spec/ambientWire';
import { LOOK_CLOUDS_WIRE, LOOK_WEATHER_WIRE } from '../../../library/sdk/spec/lookWire';
import { atmosphereFromLook } from '../../../library/sdk/spec/lookAtmosphere';
import { WetnessController } from '../../../library/sdk/spec/wetness';
import { parseWorldSource } from '../../src/project/world';
import { compileWithStdLook } from '../support/look';
import {
  GOLDEN,
  NIGHT,
  NOON,
  baseAtmosphere,
  compileWorldBundlePayload,
  testCamera,
} from '../support/worldatmo';
import {
  probeSwitch,
  runBrowserModule,
  runWebgl2Probes,
  THREE_TEST_PRELUDE,
} from '../support/chromeHarness';
import { WORLD_SKY_FRAGMENT_GLSL } from '../../src/exports/worldSdk';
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
      const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: false, preserveDrawingBuffer: true });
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
          const origExp = renderer.toneMappingExposure;
          Object.assign(scene, { background: origBg, fog: origFog, environment: origEnv, environmentIntensity: 0.75 });
          const cam = new THREE.PerspectiveCamera(46, 1, 0.25, 4000);
          cam.position.set(0, 18, 36); cam.lookAt(0, 14, 0);
          const emptyScene = new THREE.Scene();
          const gotClear = new THREE.Color();
          const assertClear = (label: string, color: THREE.Color, alpha: number, wantPx: Uint8Array) => {
            renderer.getClearColor(gotClear);
            ok(Math.abs(gotClear.r - color.r) < 1e-6 && Math.abs(gotClear.g - color.g) < 1e-6 && Math.abs(gotClear.b - color.b) < 1e-6, label + ' clearColor #' + gotClear.getHexString() + ' != #' + color.getHexString());
            ok(Math.abs(renderer.getClearAlpha() - alpha) < 1e-6, label + ' clearAlpha ' + renderer.getClearAlpha() + ' != ' + alpha);
            ok(samePixels(readFrame(emptyScene, cam).px, wantPx), label + ' empty transparent clear pixels');
          };
          const clearA = new THREE.Color('#2a7f9c'), alphaA = 0.25;
          const clearB = new THREE.Color('#c43d2a'), alphaB = 0.4;
          const clearC = new THREE.Color('#4b2e83'), alphaC = 0.15;
          renderer.setClearColor(clearA, alphaA);
          const clearAPx = readFrame(emptyScene, cam).px;
          renderer.setClearColor(clearB, alphaB);
          const clearBPx = readFrame(emptyScene, cam).px;
          renderer.setClearColor(clearC, alphaC);
          const clearCPx = readFrame(emptyScene, cam).px;
          renderer.setClearColor(clearA, alphaA);
          renderer.shadowMap.enabled = true;
          const atmo = createAshfoxWorldAtmosphere(scene, renderer);
          atmo.attach(root, cam);
          assertClear('attach before enable', clearA, alphaA, clearAPx);
          eq(atmo.setEnabled(true), true, 'atmo enables');
          eq(atmo.setEnabled(true), true, 'atmo repeated enable');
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
          eq(renderer.toneMappingExposure, origExp, 'exposure');
          assertClear('disable', clearA, alphaA, clearAPx);
          renderer.setClearColor(clearB, alphaB);
          atmo.setEnabled(false);
          assertClear('repeated disable no-op', clearB, alphaB, clearBPx);
          atmo.setEnabled(true);
          atmo.setEnabled(true);
          atmo.detach();
          assertClear('detach', clearB, alphaB, clearBPx);
          renderer.setClearColor(clearC, alphaC);
          atmo.attach(root, cam);
          atmo.setEnabled(true);
          atmo.dispose();
          eq(scene.background, origBg, 'bg dispose'); eq(scene.fog, origFog, 'fog dispose');
          eq(renderer.toneMappingExposure, origExp, 'exposure dispose');
          assertClear('dispose', clearC, alphaC, clearCPx);
          renderer.setClearColor(0x000000, 1);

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
            const nightFog = scene.fog as THREE.FogExp2;
            const nightClear = new THREE.Color();
            renderer.getClearColor(nightClear);
            ok(nightFog instanceof THREE.FogExp2 && sameColor(nightFog.color, nightClear), tc.label + ' night fog===clear');
            ok(
              nightFog.color.r + nightFog.color.g + nightFog.color.b <
                altExpected.r + altExpected.g + altExpected.b,
              tc.label + ' night fog stays deeper than unattenuated haze',
            );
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
        // 2f. Canopy visibility is captured once per interval and restored on disable, release, detach, or dispose.
        {
          const mk = (visible = true) => {
            const mat = new THREE.MeshBasicMaterial({ name: 'world_canopy' });
            const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat);
            return ((mesh.visible = visible), { mesh, mat });
          };
          const a = mk(true), aHid = mk(false), b = mk(true), c = mk(true);
          const aRoot = new THREE.Group().add(a.mesh, aHid.mesh);
          const bRoot = new THREE.Group().add(b.mesh);
          const world = new THREE.Group().add(aRoot, bRoot);
          const vis = (ms: readonly { readonly mesh: THREE.Mesh }[]) => ms.map((x) => +x.mesh.visible).join('');
          const atmo = createAshfoxWorldAtmosphere(new THREE.Scene());
          atmo.attach(world);
          atmo.setEnabled(true);
          eq(vis([a, aHid, b]), '000', 'suppressed on enable');
          atmo.prepareRoot(aRoot);
          atmo.prepareRoot(aRoot, [a.mesh, aHid.mesh]);
          atmo.releaseRoot(aRoot);
          eq(vis([a, aHid]), '10', 'released canopy restored immediately');
          a.mesh.visible = false;
          atmo.setEnabled(false);
          eq(vis([a, b]), '01', 'disable restores retained, leaves released');
          atmo.setEnabled(true);
          eq(vis([a, b]), '00', 'enable toggles retained, leaves released');
          atmo.prepareRoot(aRoot, [a.mesh]);
          atmo.prepareRoot(bRoot, [c.mesh]);
          eq(vis([a, b, c]), '010', 'rebind suppresses and partial replace restores dropped');
          atmo.prepareRoot(aRoot, [a.mesh, aHid.mesh]);
          atmo.releaseRoot(aRoot);
          eq(vis([a, aHid]), '00', 'rebind preserves caller-hidden state');
          atmo.detach();
          eq(vis([b, c]), '11', 'detach restores retained canopy');
          atmo.attach(new THREE.Group());
          atmo.setEnabled(true);
          eq(vis([b, c]), '11', 'detached canopy not toggled after re-attach');
          atmo.prepareRoot(bRoot, [b.mesh]);
          eq(b.mesh.visible, false, 'rebound root suppressed before dispose');
          atmo.dispose();
          eq(b.mesh.visible, true, 'dispose restores canopy');
          for (const item of [a, aHid, b, c]) (item.mesh.geometry.dispose(), item.mat.dispose());
        }
        // 2g. Rigged camera world pose anchors sky centering (in parent space) and uCloudCamPos across update/updateStill.
        {
          const mkRig = (rigPos: [number, number, number] | null, skyOff = false) => {
            const s = new THREE.Scene();
            if (skyOff) { s.position.set(10, -5, 20); s.rotation.y = 0.6; }
            const atmo = createAshfoxWorldAtmosphere(s);
            atmo.attach(new THREE.Group());
            atmo.setEnabled(true);
            const sky = s.getObjectByName('ashfoxWorldSky') as THREE.Mesh;
            const uCam = (sky.material as THREE.ShaderMaterial).uniforms.uCloudCamPos!.value as THREE.Vector3;
            const cam = new THREE.PerspectiveCamera(46, 1.6, 0.25, 4000);
            const rig = rigPos ? new THREE.Group() : null;
            if (rig && rigPos) {
              rig.position.set(...rigPos);
              rig.rotation.set(0.2, -0.7, 0.1);
              cam.position.set(1, 2, 3);
              rig.add(cam);
              s.add(rig);
            }
            return { atmo, sky, uCam, cam, rig };
          };
          const near = (a: THREE.Vector3, b: THREE.Vector3, msg: string) =>
            ok(a.distanceTo(b) < 1e-4, msg + ': ' + a.toArray() + ' != ' + b.toArray());
          const skyCenter = (m: THREE.Mesh) => (m.updateWorldMatrix(true, false), m.getWorldPosition(new THREE.Vector3()));
          const flat = mkRig(null), rigged = mkRig([100, 20, -30], true);
          const refScene = new THREE.Scene(), refRig = new THREE.Group().add(new THREE.Object3D());
          refScene.position.set(10, -5, 20); refScene.rotation.y = 0.6;
          refRig.position.copy(rigged.rig!.position); refRig.rotation.copy(rigged.rig!.rotation);
          refRig.children[0]!.position.copy(rigged.cam.position); refScene.add(refRig);
          const worldAt = () => (refScene.updateMatrixWorld(true), refRig.children[0]!.getWorldPosition(new THREE.Vector3()));
          flat.cam.position.copy(worldAt());
          for (const [label, step, dy] of [['update', (a: any, c: THREE.Camera) => a.update(c, 0), 0], ['updateStill', (a: any, c: THREE.Camera) => a.updateStill(c), 0], ['rig-move-update', (a: any, c: THREE.Camera) => a.update(c, 0), 80], ['rig-move-still', (a: any, c: THREE.Camera) => a.updateStill(c), 15]] as const) {
            if (dy) { rigged.rig!.position.x += dy; refRig.position.x += dy; flat.cam.position.copy(worldAt()); }
            const want = worldAt();
            step(flat.atmo, flat.cam);
            step(rigged.atmo, rigged.cam);
            near(rigged.uCam, want, label + ' uCloudCamPos');
            near(rigged.uCam, flat.uCam, label + ' uCloudCamPos flat===rig');
            near(skyCenter(rigged.sky), want, label + ' sky center');
            near(skyCenter(rigged.sky), skyCenter(flat.sky), label + ' sky flat===rig');
            eq(rigged.cam.position.toArray().join(','), '1,2,3', label + ' cam local unchanged');
          }
          flat.atmo.dispose();
          rigged.atmo.dispose();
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
  // Physical clouds/fog/weather DSL & three-engine weather/atmosphere wire parity.
  const phys = (n: string, b: string) =>
    atmosphereFromLook(
      compileWithStdLook(
        parseWorldSource(
          `ashfox 1\nworld ${n} { terrain { size = 64u; chunk_size = 64u; seed = 7; edge = ocean; hydrology { rivers = 0; lakes = false; } } look { preset = sunlit_voxel; ${b} } region core { landform = continent; at = (0, 0); radius = 28; elevation = 4; climate = temperate; blend = 2; } }`,
          `${n}.ashfox`,
        ),
        { structures: new Map(), models: new Map(), file: `${n}.ashfox` },
      ).look,
    );
  const body =
    'clouds { altitude = 180; coverage = 0.72; density = 1.6; contrast = 1.35; } fog { density = 0.0025; height_falloff = 0.02; } weather { rain = 0.5; wetness = 0.8; puddle_level = 0.6; ripple_rate = 0; }';
  const aAtmo = phys('phys_a', body);
  assert.deepEqual(aAtmo, phys('renamed_b', body));
  assert.deepEqual(aAtmo.clouds, { altitude: 180, coverage: 0.72, density: 1.6, contrast: 1.35 });
  assert.deepEqual([aAtmo.fogDensity, aAtmo.fogHeightFalloff], [0.0025, 0.02]);
  assert.deepEqual(aAtmo.weather, { rain: 0.5, wetness: 0.8, puddleLevel: 0.6, rippleRate: 0 });
  const bad =
    'clouds { density = -1; }|clouds { contrast = -0.1; }|fog { height_falloff = -0.01; }|weather { ripple_rate = -1; }|weather { puddle_level = 1.2; }|fog_density = 0.002; fog { density = 0.002; }';
  for (const s of bad.split('|')) assert.throws(() => phys('bad_look', s));
  const w = new WetnessController();
  w.setWetness({ rainIntensity: 0.9, surfaceWetness: 0.9, puddleCoverage: 0.7, rippleRate: 0 });
  w.update(2);
  assert.deepEqual([w.getRippleRate(), w.getRippleTime()], [0, 0]);
  w.setWetness({ rainIntensity: 0, surfaceWetness: 0.8, puddleCoverage: 0.6 });
  assert.deepEqual([w.getState().surfaceWetness, w.getState().puddleCoverage], [0.8, 0.6]);
  const z = { wetness: 0, cloud: 0, impact: null };
  const chk = (r: Record<string, unknown>) =>
    checkWorldWeather({ weatherPresets: [{ preset: 'w', precipKind: 'none', response: r }] });
  chk({ ...z, rain: 0, puddleLevel: 0, rippleRate: 0 });
  for (const k of ['extra', 'rippleRate', 'puddleLevel'] as const)
    assert.throws(() => chk({ ...z, [k]: k === 'puddleLevel' ? 1.5 : k === 'extra' ? 1 : -1 }));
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
    assert.deepEqual(gDef[p.preset], p, p.preset);
    const w = `wetness = ${p.wetness}f, cloud = ${p.cloud}f, rain = ${p.precipKind === 'rain' ? p.precipIntensity : 0}f, puddleLevel = ${p.puddleLevel}f, rippleRate = ${p.rippleRate}f, hasRain = true, hasPuddleLevel = true, hasRippleRate = true, impact = ${JSON.stringify(p.impact)}`;
    assert.ok(ln(unityCs, `["${p.preset}"] = new WeatherResponse`).includes(w), p.preset);
  }
  const gdOk =
    'uCloudDensity|uCloudContrast|fog_height_falloff|uAshfoxRippleRate|_wet_ripple_rate > 0.0|sections.weather = LOOK_WEATHER|if not WEATHER_RESPONSE_FIELDS.has(key) and key != "impact":';
  const csOk =
    '_CloudDensity|_CloudContrast|_AshfoxFogHeightFalloff|_AshfoxRippleRate|_wetRippleRate > 0f|Nested("weather", Weather)|BindWeatherAndClouds|hasRain|hasPuddleLevel|hasRippleRate|hasDensity|hasContrast';
  for (const s of gdOk.split('|')) assert.ok(godotGd.includes(s), s);
  for (const s of csOk.split('|')) assert.ok(unityCs.includes(s), s);
  // Real WebGL2 shader invariants: zero density, finite grazing paths, monotonic extinction & bounded steps.
  const cloudGlsl = WORLD_SKY_FRAGMENT_GLSL.slice(
    WORLD_SKY_FRAGMENT_GLSL.indexOf('// @ashfox:generated-start noise'),
    WORLD_SKY_FRAGMENT_GLSL.indexOf('\nvoid main()'),
  );
  const [probes] = await runWebgl2Probes([
    {
      label: 'cloud-volume-3208',
      glsl: cloudGlsl,
      main: probeSwitch([
        'ashfoxEvalCloudVolume(26,4,vec3(0.0),vec3(0.0,0.4,0.92),vec3(0.0,0.5,0.86),vec3(1.0),vec3(0.5),vec3(0.1,0.3,0.7),0.6,0.0,1.0,220.0,0.0,vec2(0.92,0.39),7.5,0.5)',
        'ashfoxEvalCloudVolume(26,4,vec3(0.0),vec3(0.0,0.4,0.92),vec3(0.0,0.5,0.86),vec3(1.0),vec3(0.5),vec3(0.1,0.3,0.7),0.0,1.0,1.0,220.0,0.0,vec2(0.92,0.39),7.5,0.5)',
        'ashfoxEvalCloudVolume(64,12,vec3(0.0,10.0,0.0),normalize(vec3(0.0,0.015,1.0)),vec3(0.0,0.4,0.92),vec3(1.0),vec3(0.5),vec3(0.1,0.3,0.7),0.7,1.2,1.0,220.0,5.0,vec2(0.92,0.39),7.5,0.5)',
        'ashfoxEvalCloudVolume(26,4,vec3(0.0),normalize(vec3(0.2,0.45,0.87)),vec3(0.0,0.5,0.86),vec3(1.0),vec3(0.5),vec3(0.1,0.3,0.7),0.8,0.5,1.0,220.0,0.0,vec2(0.92,0.39),7.5,0.5)',
        'ashfoxEvalCloudVolume(26,4,vec3(0.0),normalize(vec3(0.2,0.45,0.87)),vec3(0.0,0.5,0.86),vec3(1.0),vec3(0.5),vec3(0.1,0.3,0.7),0.8,2.5,1.0,220.0,0.0,vec2(0.92,0.39),7.5,0.5)',
        'vec4(ashfoxCloudShellSpan(0.0,10.0,220.0,200.0),ashfoxCloudShellSpan(0.05,10.0,220.0,200.0))',
      ]),
      count: 6,
    },
  ]);
  const [zeroD, zeroC, grazing, thin, thick, spans] = probes!;
  assert.deepEqual([...zeroD!], [0, 0, 0, 0]);
  assert.deepEqual([...zeroC!], [0, 0, 0, 0]);
  assert.ok(grazing!.every(Number.isFinite) && spans!.every((v) => Number.isFinite(v) && v >= 0));
  assert.ok(spans![1]! - spans![0]! <= 1800.1 && spans![3]! - spans![2]! <= 1800.1);
  assert.ok(thick![3]! >= thin![3]!, 'monotonic cloud opacity with density');
  console.log(
    'sdkatmo: cross-engine parity + real WebGL2 compiled GLB atmosphere, PMREM & world intent verified',
  );
};

registerTest(run());

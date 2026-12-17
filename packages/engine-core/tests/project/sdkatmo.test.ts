import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { generateAllRuntimeSdks } from '../../src';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { parseWorldSource } from '../../src/project/world';
import { gradeShader } from '../../src/sdk/grade';
import {
  WORLD_ATMO_TUNING,
  WORLD_SKY_FRAGMENT_GLSL,
  WORLD_WATER_TUNING,
} from '../../src/exports/worldSdk';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import { GOLDEN, NIGHT, NOON, baseAtmosphere, testCamera } from '../support/worldatmo';
import { compileWithStdLook } from '../support/look';
import { runBrowserModule } from '../support/chromeHarness';
import { registerTest } from '../support/pending';
import { verifyGodotBindings } from './godotbindings';
import { verifyGodotWorld } from './godotworld';
import { verifyUnityLook } from './unitylook';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

const compileAtmoWorld = () => {
  const world = compileWithStdLook(
    parseWorldSource(
      `ashfox 1
world atmo_probe {
  terrain { size = 64u; chunk_size = 64u; seed = 7; edge = ocean; hydrology { rivers = 0; lakes = false; } }
  region peak { landform = ridged_spire; at = (0, 0); radius = 24; elevation = 24; climate = tundra; blend = 6; }
  region basin { landform = continent; at = (0, 0); radius = 44; elevation = 4; climate = temperate; blend = 0; }
}`,
      'atmo_probe.ashfox',
    ),
    { structures: new Map(), models: new Map(), file: 'atmo_probe.ashfox' },
  );
  const bundle = buildWorldGltfBundle(world);
  return {
    manifest: JSON.parse(bundle.manifestJson) as Record<string, unknown>,
    horizonB64: Buffer.from(bundle.horizonGlbBytes).toString('base64'),
    chunkB64: Buffer.from(bundle.chunks[0]!.glbBytes).toString('base64'),
  };
};

const run = async (): Promise<void> => {
  // 1. Pure data: cross-engine physical sky, grade, tuning SSOT & render-core thin SDK imports.
  assert.ok(Object.isFrozen(WORLD_ATMO_TUNING));
  const sdks = generateAllRuntimeSdks(['world.alpine']);
  const threeTs = sdks.three[0]!.content;
  const csRuntime = sdks.unity.find((f) => f.fileName === 'AshfoxRuntime.cs')!.content;
  const csSkyShader = sdks.unity.find((f) => f.fileName === 'AshfoxWorldSky.shader')!.content;
  const gdRuntime = sdks.godot.find((f) => f.fileName === 'ashfox_runtime.gd')!.content;
  const gdSkyShader = sdks.godot.find((f) => f.fileName === 'ashfox_world_sky.gdshader')!.content;

  for (const skySrc of [WORLD_SKY_FRAGMENT_GLSL, csSkyShader, gdSkyShader]) {
    for (const sym of [
      'ashfoxEvalPhysicalSky(',
      'ashfoxEvalCloudLayers(',
      'ashfoxEvalSunDisc(',
      'ashfoxHgPhase(',
    ]) {
      assert.ok(skySrc.includes(sym), sym);
    }
  }
  const unityGrade = sdks.unity.find((f) => f.fileName === 'AshfoxWorldGrade.shader')!.content;
  assert.ok(unityGrade.includes(gradeShader('float3')));
  assert.ok(gdRuntime.includes('extractBloom('));
  assert.doesNotMatch(unityGrade, /TONE_MAPPER_ACES|LinearToSRGB/);
  for (const pat of [
    /createAshfoxWorldAtmosphere/,
    /createAshfoxWorldPost/,
    /\bfunction neutralGrade\(/,
    /\bnew WorldGradeLut\(/,
    /ashfoxLinearToSrgb/,
    /new CSM\(/,
    /export const WORLD_ATMO_TUNING\b/,
    /export const WORLD_WATER_TUNING\b/,
  ])
    assert.match(threeTs, pat);

  verifyUnityLook(sdks.unity, csRuntime, csSkyShader);
  assert.match(gdRuntime, /func configure_world_atmosphere\(/);
  verifyGodotWorld(gdRuntime);
  verifyGodotBindings(gdRuntime);
  assert.match(gdRuntime, /TONE_MAPPER_LINEAR/);
  assert.match(gdRuntime, /fog_aerial_perspective/);
  for (const [name, spec] of Object.entries({ LOOK_QUALITY_TIERS, WORLD_ATMO_TUNING })) {
    const rows = gdRuntime.split('\n').filter((line) => line.startsWith(`const ${name} := `));
    assert.equal(rows.length, 1);
    assert.deepEqual(JSON.parse(rows[0]!.split(' := ')[1]!), spec);
  }
  assert.equal(LOOK_QUALITY_TIERS.mobile.gtaoScale, 0);
  assert.equal(gdRuntime.match(/WorldGrade\.new\(/g)?.length, 1);
  assert.equal(gdRuntime.match(/CameraPost\.new\(/g)?.length, 1);
  assert.ok(gdRuntime.includes(String(LOOK_QUALITY_TIERS.balanced.csmMaxFar)));
  assert.ok(gdRuntime.includes('env.ssr_enabled = false'));
  assert.ok(csRuntime.includes(String(WORLD_WATER_TUNING.pomMidTierMaxM)));

  const renderWorldSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'packages/render-core/src/worldRender.ts'),
    'utf8',
  );
  assert.match(renderWorldSrc, /packages\/library\/sdk\/three\/adapters\/v185/);
  assert.match(renderWorldSrc, /\bcreateAshfoxRuntime\b/);
  assert.match(renderWorldSrc, /\bnew ObservationOutput\(/);
  assert.doesNotMatch(
    renderWorldSrc,
    /\b(?:rainShelter|createRainStreaks|WorldSceneScope|loadWorldFromManifestUrl|ObservationStage)\b/,
  );

  // 2. Real Chrome WebGL2: compiled world GLB via GLTFLoader, atmosphere lifecycle, rendered
  //    frames, real GPU PMREM bake invalidation, load failure, remount & GPU teardown.
  const compiled = compileAtmoWorld();
  const gpu = await runBrowserModule<{ readonly ok: boolean; readonly glErr: number }, unknown>(
    `
    import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
    import { MeshoptDecoder } from 'meshoptimizer';
    ${threeTs}
    const b64Blob = (b64: string, type: string) => {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      return URL.createObjectURL(new Blob([bytes], { type }));
    };
    export async function run(p: any) {
      const { GOLDEN, NIGHT, NOON, atmosphere, compiled, cams } = p;
      const eq = (a: unknown, b: unknown, m: string) => { if (a !== b) throw new Error(m + ': ' + a + ' !== ' + b); };
      const ok = (c: unknown, m: string) => { if (!c) throw new Error(m); };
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
          atmo.update(cam, 0.016); atmo.update(cam, 0.016);
          eq(scene.environment, env1, 'no per-frame rebake');
          atmo.setStage(NIGHT, { bake: true });
          const env2 = scene.environment;
          ok(env2 instanceof THREE.Texture && env2 !== env1, 'stage change rebakes');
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
            eq(unattached.atmosphere, undefined, 'no atmo'); eq(unattached.post, undefined, 'no post');
            const lights = rtScene.getObjectsByProperty('isPointLight', true);
            eq(lights.length, LOOK_QUALITY_TIERS[tier].maxPointLights, 'point lights');
            unattached.setQuality(tier);
            eq(rtScene.getObjectsByProperty('isPointLight', true)[0], lights[0], 'reuses lights');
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
          for (const [tier, atmoOn, postOn] of [['high', true, true], ['mobile', true, false], ['high', false, true], ['mobile', false, false]] as const) {
            attached.atmosphere!.setEnabled(atmoOn);
            attached.post!.setEnabled(postOn);
            attached.setQuality(tier);
            eq(attached.atmosphere?.isAttached(), true, 'attached');
            eq(attached.atmosphere?.isActive(), atmoOn, 'atmoOn');
            eq(attached.post?.isEnabled(), postOn, 'postOn');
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
          eq(attached.post?.isEnabled(), false, 'post stays off');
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
        clouds: { coverage: 0.58, altitude: 340 },
        valleyMist: { altitude: 18, density: 0.28 },
      }),
      compiled,
      cams: [testCamera(0, { fov: 33 }).camera, testCamera(0, { fov: 70 }).camera],
    },
  );
  assert.equal(gpu.ok, true);
  assert.equal(gpu.glErr, 0, 'zero WebGL2 errors in sdkatmo');
  console.log(
    'sdkatmo: cross-engine parity + real WebGL2 compiled GLB atmosphere, PMREM & world intent verified',
  );
};

registerTest(run());

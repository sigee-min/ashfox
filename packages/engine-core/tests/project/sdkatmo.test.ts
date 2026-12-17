import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { generateAllRuntimeSdks } from '../../src';
import { gradeShader } from '../../src/sdk/grade';
import {
  WORLD_ATMO_TUNING,
  WORLD_SKY_FRAGMENT_GLSL,
  WORLD_WATER_TUNING,
} from '../../src/exports/worldSdk';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import { GOLDEN, NIGHT, NOON, baseAtmosphere, testCamera } from '../support/worldatmo';
import { WORLD_WIRE_FIXTURE } from './worldwirefix';
import { runBrowserModule } from '../support/chromeHarness';
import { registerTest } from '../support/pending';
import { verifyGodotBindings } from './godotbindings';
import { verifyGodotWorld } from './godotworld';
import { verifyUnityLook } from './unitylook';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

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
  for (const [name, spec] of Object.entries({
    LOOK_QUALITY_TIERS,
    WORLD_ATMO_TUNING,
  })) {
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

  // 2. Real Chrome WebGL2: generated Three SDK atmosphere lifecycle, night fill, real GPU PMREM bake
  //    invalidation (zero prototype patches), quality/intent transitions & water uniform binding.
  const gpu = await runBrowserModule<{ readonly ok: boolean; readonly glErr: number }, unknown>(
    `
    ${threeTs}
    export async function run(p: any) {
      const { GOLDEN, NIGHT, NOON, atmosphere, worldWire, cams } = p;
      const eq = (a: unknown, b: unknown, m: string) => { if (a !== b) throw new Error(m + ': ' + a + ' !== ' + b); };
      const ok = (c: unknown, m: string) => { if (!c) throw new Error(m); };
      const renderer = new THREE.WebGLRenderer({ antialias: false });
      renderer.setSize(32, 32, false);
      const gl = renderer.getContext();
      try {
        // 2a. Attach / enable / update / disable / dispose restores scene state.
        {
          const scene = new THREE.Scene();
          const root = new THREE.Group();
          root.userData.worldMeta = { size: 256, worldState: { defaultStage: 'golden_hour', timeStages: [GOLDEN] } };
          const terrain = new THREE.Mesh(new THREE.BoxGeometry(10, 1, 10), new THREE.MeshStandardMaterial({ name: 'world_terrain' }));
          root.add(terrain);
          scene.add(root);
          const origBg = new THREE.Color('#123456'), origFog = new THREE.Fog('#abcdef', 1, 50), origEnv = new THREE.Texture();
          Object.assign(scene, { background: origBg, fog: origFog, environment: origEnv, environmentIntensity: 0.75 });
          const cam = new THREE.PerspectiveCamera(46, 1.6, 0.25, 4000);
          const atmo = createAshfoxWorldAtmosphere(scene);
          atmo.attach(root, cam);
          eq(atmo.setEnabled(true), true, 'atmo enables');
          atmo.update(cam, 0.5);
          eq(scene.background, null, 'sky clears background');
          ok(scene.fog instanceof THREE.FogExp2 && scene.fog !== origFog, 'fog replaced');
          ok(atmo.getWaterEnv().aerial!.uAerialFogDensity.value > 0, 'aerial density > 0');
          eq(terrain.material.defines?.USE_CSM, 1, 'CSM enabled on terrain');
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
          terrain.geometry.dispose(); terrain.material.dispose(); origEnv.dispose();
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
            root.userData.worldMeta = { size: 256, worldState: { defaultStage: 'noon', timeStages: [NOON, NIGHT] } };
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
          root.userData.worldMeta = { size: 256, seaLevel: 12, worldState: { defaultStage: 'noon', timeStages: [NOON, NIGHT] }, atmosphere };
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

        // 2d. World intent (quality/camera transitions & water uniform binding) on real WebGLRenderer.
        {
          renderer.shadowMap.enabled = false;
          const rtScene = new THREE.Scene();
          const hGroup = new THREE.Group();
          hGroup.add(new THREE.Mesh(new THREE.BoxGeometry(4, 1, 4), new THREE.MeshStandardMaterial()));
          const bodies = [0, 1].map((bodyIndex) => {
            const normalMap = new THREE.Texture();
            const mat = new THREE.MeshStandardMaterial({ name: 'world_water', normalMap });
            mat.userData.ashfoxWater = { bodyIndex };
            const mesh = new THREE.Mesh(new THREE.PlaneGeometry(), mat);
            mesh.name = 'water_' + bodyIndex;
            hGroup.add(mesh);
            return { name: mesh.name, normalMap };
          });
          const rt = createAshfoxRuntime({
            scene: rtScene, loader: { loadAsync: async () => ({ scene: hGroup, animations: [] }) },
            renderer, manifest: { name: 'test', assets: [] },
          });
          const worldManifest = {
            ...worldWire, id: 'test_world', size: 64, chunkSize: 64, chunksPerAxis: 1,
            horizonFile: 'horizon.glb', chunks: [], worldState: { defaultStage: 'noon', timeStages: [], weatherPresets: [] },
          };
          const lens = new THREE.PerspectiveCamera();
          const unattached = await rt.loadWorld('test_world', { camera: lens, manifest: worldManifest, enableAtmosphere: false });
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

          const attached = await rt.loadWorld('test_world', { camera: lens, manifest: worldManifest, quality: 'high' });
          for (const [tier, atmoOn, postOn] of [['high', true, true], ['mobile', true, false], ['high', false, true], ['mobile', false, false]] as const) {
            attached.atmosphere!.setEnabled(atmoOn);
            attached.post!.setEnabled(postOn);
            attached.setQuality(tier);
            eq(attached.atmosphere?.isAttached(), true, 'attached');
            eq(attached.atmosphere?.isActive(), atmoOn, 'atmoOn');
            eq(attached.post?.isEnabled(), postOn, 'postOn');
            for (const { name, normalMap } of bodies) {
              const mesh = rtScene.getObjectByName(name) as THREE.Mesh;
              ok(mesh.material instanceof THREE.ShaderMaterial, 'water shader');
              const u = (mesh.material as THREE.ShaderMaterial).uniforms;
              eq(u.uRippleMap?.value, normalMap, 'rippleMap'); eq(u.uHasRippleMap?.value, 1, 'hasRipple');
              eq(u.uWaterCausticOctaves?.value, LOOK_QUALITY_TIERS[tier].waterCausticOctaves, 'caustics');
            }
          }
          attached.atmosphere!.detach();
          attached.setQuality('high');
          eq(attached.atmosphere, undefined, 'detached');
          eq(attached.post?.isEnabled(), false, 'post stays off');
          attached.dispose();
          rt.dispose();
        }
        return { ok: true, glErr: gl.getError() };
      } finally {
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
      worldWire: WORLD_WIRE_FIXTURE,
      cams: [testCamera(0, { fov: 33 }).camera, testCamera(0, { fov: 70 }).camera],
    },
  );
  assert.equal(gpu.ok, true);
  assert.equal(gpu.glErr, 0, 'zero WebGL2 errors in sdkatmo');
  console.log(
    'sdkatmo: cross-engine parity + real WebGL2 atmosphere, PMREM & world intent verified',
  );
};

registerTest(run());

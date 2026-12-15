import { verifyGodotWorld } from './godotworld';
import { verifyGodotBindings } from './godotbindings';
import { verifyUnityLook } from './unitylook';
import { verifyGrade } from './grade';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import * as THREE from 'three';
import { generateAllRuntimeSdks } from '../../src';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import {
  WORLD_ATMO_TUNING,
  WORLD_SKY_FRAGMENT_GLSL,
  WORLD_WATER_TUNING,
} from '../../src/exports/worldSdk';
import { verifyWorldIntent } from '../support/worldintent';
import type {
  AshfoxWorldAtmosphere,
  AshfoxWorldTimeStage,
} from '../../../../packages/library/sdk/three/core/worldTypes';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

const ASSET_IDS = ['world.alpine'];

const run = async (): Promise<void> => {
  assert.ok(Object.isFrozen(WORLD_ATMO_TUNING), 'WORLD_ATMO_TUNING must be frozen');

  const sdks = generateAllRuntimeSdks(ASSET_IDS);
  const threeTs = sdks.three[0]!.content;
  const csRuntime = sdks.unity.find((f) => f.fileName === 'AshfoxRuntime.cs')!.content;
  const csSkyShader = sdks.unity.find((f) => f.fileName === 'AshfoxWorldSky.shader')!.content;
  const gdRuntime = sdks.godot.find((f) => f.fileName === 'ashfox_runtime.gd')!.content;
  const gdSkyShader = sdks.godot.find((f) => f.fileName === 'ashfox_world_sky.gdshader')!.content;

  // 1. Cross-engine physical sky, tiered clouds, Rayleigh/Mie, CSM, AO, bloom & PBR Neutral parity
  for (const [name, skySrc] of [
    ['three', WORLD_SKY_FRAGMENT_GLSL],
    ['unity', csSkyShader],
    ['godot', gdSkyShader],
  ] as const) {
    assert.match(skySrc, /ashfoxEvalPhysicalSky\(/, `${name} sky shader uses physical sky kernel`);
    assert.match(skySrc, /ashfoxEvalCloudLayers\(/, `${name} sky shader uses tiered cloud kernel`);
    assert.match(skySrc, /ashfoxEvalSunDisc\(/, `${name} sky shader uses solar disc kernel`);
    assert.match(skySrc, /ashfoxHgPhase\(/, `${name} sky shader implements Mie HG phase`);
  }

  verifyGrade(
    sdks.unity.find((f) => f.fileName === 'AshfoxWorldGrade.shader')!.content,
    gdRuntime,
    csRuntime,
  );
  assert.match(threeTs, /createAshfoxWorldAtmosphere/);
  assert.match(threeTs, /createAshfoxWorldPost/);
  assert.doesNotMatch(threeTs, /EffectComposer|GTAOPass|UnrealBloomPass|OutputPass/);
  assert.match(threeTs, /\bfunction neutralGrade\(/, 'three SDK includes PBR Neutral');
  assert.match(threeTs, /\bnew WorldGradeLut\(/, 'three SDK creates the filmic grade LUT');
  assert.match(threeTs, /ashfoxLinearToSrgb/);
  assert.match(threeTs, /new CSM\(/);
  assert.match(threeTs, /vAshfoxAerial/);

  verifyUnityLook(sdks.unity, csRuntime, csSkyShader);
  assert.match(gdRuntime, /func configure_world_atmosphere\(/);
  verifyGodotWorld(gdRuntime);
  verifyGodotBindings(gdRuntime);
  assert.match(gdRuntime, /TONE_MAPPER_LINEAR/);
  assert.match(gdRuntime, /fog_aerial_perspective/);
  const atmosphereSpecs = { LOOK_QUALITY_TIERS, WORLD_ATMO_TUNING };
  for (const [name, spec] of Object.entries(atmosphereSpecs)) {
    const rows = gdRuntime.split('\n').filter((line) => line.startsWith(`const ${name} := `));
    assert.equal(rows.length, 1);
    assert.deepEqual(JSON.parse(rows[0]!.split(' := ')[1]!), spec);
  }
  assert.equal(LOOK_QUALITY_TIERS.mobile.gtaoScale, 0);
  assert.match(
    gdRuntime,
    /var ao := float\(_tier.gtaoScale\)\s+env.ssao_enabled = ao > 0\s+env.ssil_enabled = ao > 0/,
  );
  assert.match(gdRuntime, /env\.glow_enabled = false/);
  assert.match(gdRuntime, /ev, _look\.bloom\.threshold, _look\.bloom\.intensity, _tier\.bloomMips/);
  assert.match(gdRuntime, /env\.tonemap_exposure = 1\.0\s+env\.adjustment_enabled = false/);
  assert.doesNotMatch(gdRuntime, /adjustment_(?:contrast|saturation|color_correction)/);
  assert.equal(gdRuntime.match(/WorldGrade\.new\(/g)?.length, 1);
  assert.equal(gdRuntime.match(/CameraPost\.new\(/g)?.length, 1);
  for (const binding of [
    /_configure_sky\(sky_shader\)\s+_attach_post\(\)\s+_apply_atmosphere_stage\(\)/,
    /if add_camera:\s+effects\.append\(_camera_effect\)\s+effects\.append\(_grade_effect\)/,
    /camera\.fov = _camera_intent\.fov\s+if not is_instance_valid\(_world_env\):\s+return/,
    /if create_post:\s+_camera_effect = CameraPost\.new\(\)\s+if create_post or _post_compositor != _world_env\.compositor:\s+_attach_post\(\)/,
    /func dispose\(\) -> void:\s+if _disposed:\s+return\s+_disposed = true\s+if is_instance_valid\(_runtime\):\s+_runtime\._worlds\.erase\(self\)\s+_runtime = null\s+_restore_lens\(\)[\s\S]*?_detach_camera\(\)/,
    /var ev: float = 0\.0\s+if _camera_effect == null:\s+ev = float\(_look\.exposureEv\)\s+if _anchor\.is_empty\(\) and not _camera_intent\.is_empty\(\):\s+ev = float\(_camera_intent\.exposure\.targetEv\)/,
  ]) {
    assert.match(gdRuntime, binding);
  }
  assert.match(gdRuntime, /e\.targetEv, e\.minEv, e\.maxEv/);
  assert.match(gdRuntime, /exp2\(c\.bias \+ ev\)/);
  assert.match(gdRuntime, /shadow_blur = .*_tier.shadowFilter/);
  assert.match(gdRuntime, /directional_shadow_max_distance = _tier.csmMaxFar/);
  assert.doesNotMatch(
    gdRuntime,
    /(?:env\.(?:ssao|ssil|glow)_\w+|_sun_light\.directional_shadow_max_distance) = (?:1\.35|1\.45|0\.65|0\.28|145)|STAGED_GODOT_POST_|ASHFOX_ATMO_/,
  );
  assert.match(gdRuntime, /_tier.msaaSamples >= 2 and _tier.alphaToCoverage/);
  assert.match(gdRuntime, /render_mode alpha_to_coverage/);
  assert.match(gdSkyShader, /ashfoxEvalPhysicalSky\(.*mie_halo, alpenglow\)/);
  assert.match(
    gdSkyShader,
    /ashfoxEvalCloudLayers\(cloud_layers, .*cloud_cover, cloud_altitude, sky_time\)/,
  );
  assert.match(gdRuntime, /look_error\(doc.atmosphere, false\)/);
  assert.match(gdRuntime, /ashfox\.get\("look"\)[\s\S]*look_error\(value, true\)/);

  // 1b. 4-way tuning SSOT parity across engine-core, Three SDK, Unity SDK, and Godot SDK (#091)
  assert.match(
    threeTs,
    /export const WORLD_ATMO_TUNING\b/,
    'three SDK inlines the spec atmo tuning',
  );
  assert.match(
    threeTs,
    /export const WORLD_WATER_TUNING\b/,
    'three SDK inlines the spec water tuning',
  );
  const gdAtmo = sdks.godot.find((f) => f.fileName === 'ashfox_runtime.gd')!.content;
  assert.ok(gdAtmo.includes(String(LOOK_QUALITY_TIERS.balanced.csmMaxFar)));
  assert.ok(gdAtmo.includes('env.ssr_enabled = false'));
  assert.ok(csRuntime.includes(String(WORLD_WATER_TUNING.pomMidTierMaxM)));

  // 2. Zero viewer privilege & thin SDK imports in render-core
  for (const retired of [
    'scripts/landing/viewer/worldAtmosphere.js',
    'scripts/landing/viewer/worldPost.js',
    'scripts/landing/viewer/worldWater.js',
    'scripts/landing/viewer/worldLoader.js',
    'packages/render-core/src/worldAtmo.ts',
    'packages/render-core/src/worldPost.ts',
    'packages/render-core/src/worldWater.ts',
    'packages/render-core/src/worldWaterPom.ts',
    'packages/render-core/src/worldLoadHelp.ts',
    'packages/render-core/src/webglSoftware.ts',
  ]) {
    assert.equal(fs.existsSync(path.join(REPO_ROOT, retired)), false, `${retired} must be deleted`);
  }
  const renderWorldSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'packages/render-core/src/worldRender.ts'),
    'utf8',
  );
  assert.match(renderWorldSrc, /packages\/library\/sdk\/three\/adapters\/v185/);
  assert.match(renderWorldSrc, /\bcreateAshfoxWorldAtmosphere\b/);
  assert.match(renderWorldSrc, /\bnew WorldSceneScope\(/);
  assert.match(renderWorldSrc, /this\.host\.scope\.mount\(this\.host\.quality\)/);
  const scopeSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'packages/render-core/src/worldSceneScope.ts'),
    'utf8',
  );
  assert.match(scopeSrc, /library\/sdk\/three\/adapters\/v185/);
  assert.match(scopeSrc, /\bmountAshfoxWorldWater\(this\.root, \{ quality \}\)/);

  // Perspective previews delegate both alpha modes to the same SDK post pass.
  assert.match(renderWorldSrc, /import \{ ObservationOutput \} from '\.\/worldOutput'/);
  assert.match(renderWorldSrc, /\bnew ObservationOutput\(/);
  assert.match(renderWorldSrc, /\boutput\.render\(camera, Boolean\(payload\.transparent\)\)/);
  const outputSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'packages/render-core/src/worldOutput.ts'),
    'utf8',
  );
  assert.match(
    outputSrc,
    /import \{ createAshfoxWorldPost \} from '\.\.\/\.\.\/library\/sdk\/three\/adapters\/v185'/,
  );
  assert.match(outputSrc, /\bcreateAshfoxWorldPost\(/);
  assert.match(outputSrc, /alpha: transparent \? 'coverage' : 'receiver'/);

  // 3. Three.js atmosphere executes cleanly in Node without WebGL renderer
  const transpiled = ts.transpileModule(threeTs, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
    },
  });
  const mod = { exports: {} as Record<string, unknown> };
  const repoRequire = createRequire(path.join(REPO_ROOT, 'package.json'));
  new Function('exports', 'require', 'module', transpiled.outputText)(
    mod.exports,
    repoRequire,
    mod,
  );
  const createAtmo = mod.exports.createAshfoxWorldAtmosphere as CreateAtmo;
  const scene = new THREE.Scene();
  const root = new THREE.Group();
  root.userData.worldMeta = {
    size: 256,
    worldState: {
      defaultStage: 'golden_hour',
      timeStages: [
        {
          stage: 'golden_hour',
          sunElevationDeg: 14,
          sunAzimuthDeg: 235,
          skyColor: '#485c8c',
          horizonColor: '#ffc280',
          fogColor: '#e8c49e',
          fogDensity: 0.0022,
          ambientRgb: [0.82, 0.72, 0.62],
        },
      ],
    },
  };
  const terrain = new THREE.Mesh(
    new THREE.BoxGeometry(10, 1, 10),
    new THREE.MeshStandardMaterial({ name: 'world_terrain' }),
  );
  root.add(terrain);
  scene.add(root);
  const origBg = new THREE.Color('#123456');
  const origFog = new THREE.Fog('#abcdef', 1, 50);
  const origEnv = new THREE.Texture();
  scene.background = origBg;
  scene.fog = origFog;
  scene.environment = origEnv;
  scene.environmentIntensity = 0.75;
  const cam = new THREE.PerspectiveCamera(46, 1.6, 0.25, 4000);
  const atmo = createAtmo(scene);
  atmo.attach(root, cam);
  assert.equal(atmo.setEnabled(true), true);
  atmo.update(cam, 0.5);
  assert.equal(scene.background, null);
  assert.ok(scene.fog instanceof THREE.FogExp2);
  assert.notEqual(scene.fog, origFog);
  assert.ok(atmo.getWaterEnv().fogDensity > 0);
  assert.equal(terrain.material.defines?.USE_CSM, 1);
  atmo.setEnabled(false);
  assert.equal(scene.background, origBg);
  assert.equal(scene.fog, origFog);
  assert.equal(scene.environment, origEnv);
  assert.equal(scene.environmentIntensity, 0.75);
  atmo.setEnabled(true);
  atmo.dispose();
  assert.equal(scene.background, origBg);
  assert.equal(scene.fog, origFog);
  const origFromCubemap = THREE.PMREMGenerator.prototype.fromCubemap;
  const origCubeUpdate = THREE.CubeCamera.prototype.update;
  THREE.CubeCamera.prototype.update = () => undefined;
  THREE.PMREMGenerator.prototype.fromCubemap = () =>
    ({
      texture: new THREE.Texture(),
      dispose: () => undefined,
    }) as unknown as THREE.WebGLRenderTarget;
  try {
    const noShadowAtmo = createAtmo(scene, {
      shadowMap: { enabled: false },
      setClearColor: () => undefined,
    });
    noShadowAtmo.attach(root, cam);
    const unshadowedSun = scene.getObjectByName('ashfoxWorldSunLight') as
      THREE.DirectionalLight | undefined;
    assert.ok(
      unshadowedSun?.isDirectionalLight &&
        unshadowedSun.castShadow === false &&
        unshadowedSun.intensity > 0,
    );
    noShadowAtmo.dispose();
    assert.equal(scene.getObjectByName('ashfoxWorldSunLight'), undefined);
    verifyNightFill(createAtmo);
    await verifyWorldIntent(mod.exports);
  } finally {
    THREE.CubeCamera.prototype.update = origCubeUpdate;
    THREE.PMREMGenerator.prototype.fromCubemap = origFromCubemap;
  }
  origEnv.dispose();
  verifyPhase5QualityAndAtmo(mod.exports);
};

type CreateAtmo = (
  scene: THREE.Scene,
  renderer?: Record<string, unknown>,
  options?: { tuning?: typeof WORLD_ATMO_TUNING },
) => AshfoxWorldAtmosphere;

const NOON: AshfoxWorldTimeStage = {
  stage: 'noon',
  sunElevationDeg: 52,
  sunAzimuthDeg: 210,
  skyColor: '#4880ca',
  horizonColor: '#cfe4f7',
  fogColor: '#cfe4f7',
  fogDensity: 0.0012,
  ambientRgb: [0.88, 0.91, 0.96],
};

const NIGHT: AshfoxWorldTimeStage = {
  stage: 'night',
  sunElevationDeg: -14,
  sunAzimuthDeg: 315,
  skyColor: '#12182b',
  horizonColor: '#243052',
  fogColor: '#1d2642',
  fogDensity: 0.0028,
  ambientRgb: [0.24, 0.3, 0.46],
};

const readStageFill = (scene: THREE.Scene, keyCount: number) => {
  const hemi = scene.getObjectByName('ashfoxWorldSkyFill');
  assert.ok(hemi instanceof THREE.HemisphereLight);
  const keys: number[] = [];
  scene.traverse((obj) => {
    if (
      'isDirectionalLight' in obj &&
      obj.isDirectionalLight === true &&
      'intensity' in obj &&
      typeof obj.intensity === 'number'
    )
      keys.push(obj.intensity);
  });
  assert.equal(keys.length, keyCount);
  return {
    hemi: hemi.intensity,
    keys,
    env: scene.environmentIntensity,
  };
};

/** Exercise the real generated applyStage through both key-light paths and a zero-fill override. */
const verifyNightFill = (createAtmo: CreateAtmo): void => {
  for (const shadowed of [true, false]) {
    for (const ratio of [WORLD_ATMO_TUNING.nightFillRatio, 0]) {
      const scene = new THREE.Scene();
      const root = new THREE.Group();
      root.userData.worldMeta = {
        size: 256,
        worldState: { defaultStage: 'noon', timeStages: [NOON, NIGHT] },
      };
      scene.add(root);
      const atmo = createAtmo(
        scene,
        {
          shadowMap: { enabled: shadowed },
          setClearColor: () => undefined,
        },
        { tuning: { ...WORLD_ATMO_TUNING, nightFillRatio: ratio } },
      );
      try {
        atmo.attach(root, new THREE.PerspectiveCamera(46, 1.6, 0.25, 4000));
        assert.equal(atmo.setEnabled(true), true);
        const count = shadowed ? LOOK_QUALITY_TIERS.balanced.csmCascades : 1;
        const day = readStageFill(scene, count);
        assert.ok(day.hemi > 0 && day.keys.every((key) => key > 0));
        atmo.setStage(NIGHT);
        const night = readStageFill(scene, count);
        assert.ok(night.hemi <= day.hemi * ratio, 'night hemisphere fill exceeds tuned ratio');
        assert.ok(
          night.keys.every((key, i) => key <= day.keys[i]! * ratio),
          'night key fill exceeds tuned ratio',
        );
        const stageLightScale = night.keys[0]! / day.keys[0]!;
        assert.ok(
          Math.abs(night.env - day.env * stageLightScale) < 1e-9,
          'night environment fill must follow the solar key even without rebaking',
        );
        if (ratio > 0) assert.ok(night.hemi > 0 && night.keys.every((key) => key > 0));
        assert.equal(atmo.resetStage(), true);
        assert.deepEqual(readStageFill(scene, count), day, 'reset must restore noon fill');
      } finally {
        atmo.dispose();
      }
    }
  }
};

const verifyPhase5QualityAndAtmo = (exportsObj: Record<string, unknown>): void => {
  const createAtmo = exportsObj.createAshfoxWorldAtmosphere as (
    scene: THREE.Scene,
    renderer?: Record<string, unknown>,
    options?: { quality?: 'mobile' | 'balanced' | 'high' | 'ultra' },
  ) => AshfoxWorldAtmosphere;
  const expectedLayers = [
    ['mobile', 1],
    ['balanced', 2],
    ['high', 2],
    ['ultra', 3],
  ] as const;
  for (const [quality, layers] of expectedLayers) {
    const scene = new THREE.Scene();
    const atmo = createAtmo(scene, undefined, { quality });
    const sky = scene.getObjectByName('ashfoxWorldSky') as THREE.Mesh | undefined;
    const mat = sky?.material as THREE.ShaderMaterial | undefined;
    assert.equal(mat?.uniforms.uCloudLayers?.value, layers, `${quality} cloudLayers`);
    assert.doesNotMatch(mat?.fragmentShader ?? '', /#define \w+ (undefined|NaN)\b/);
    atmo.dispose();
  }
  const origFromCubemap = THREE.PMREMGenerator.prototype.fromCubemap;
  const origCubeUpdate = THREE.CubeCamera.prototype.update;
  THREE.CubeCamera.prototype.update = () => undefined;
  let bakeCount = 0;
  THREE.PMREMGenerator.prototype.fromCubemap = () => {
    bakeCount += 1;
    return {
      texture: new THREE.Texture(),
      dispose: () => undefined,
    } as unknown as THREE.WebGLRenderTarget;
  };
  try {
    const scene = new THREE.Scene();
    const root = new THREE.Group();
    root.userData.worldMeta = {
      size: 256,
      seaLevel: 12,
      worldState: { defaultStage: 'noon', timeStages: [NOON, NIGHT] },
      atmosphere: {
        preset: 'sunlit_voxel',
        sunElevationDeg: 52,
        sunAzimuthDeg: 210,
        sunKeyRgb: [1.12, 1.02, 0.86],
        skyBounceRgb: [0.28, 0.4, 0.64],
        groundBounceRgb: [122, 138, 82],
        fogColor: '#cfe4f7',
        fogDensity: 0.0018,
        fogHeightFalloff: 0.012,
        alpenglow: 0.75,
        mieHalo: 0.42,
        exposureEv: 0,
        grade: {
          warmRgb: [255, 226, 184],
          coolRgb: [168, 196, 236],
          contrast: 1.1,
          saturation: 1.1,
        },
        bloom: { threshold: 0.88, intensity: 0.25 },
        blockLightRgb: [255, 194, 122],
        nightEmissiveGain: 1,
        clouds: { coverage: 0.58, altitude: 340 },
        valleyMist: { altitude: 18, density: 0.28 },
      },
    };
    const resolveStage = exportsObj.resolveWorldAtmoStage as (
      ws: unknown,
      stage: string,
      tuning: typeof WORLD_ATMO_TUNING,
      atmo: unknown,
    ) => { valleyMistAltitude: number; valleyMistDensity: number };
    const resolvedMist = resolveStage(
      (root.userData.worldMeta as { worldState: unknown }).worldState,
      'noon',
      WORLD_ATMO_TUNING,
      (root.userData.worldMeta as { atmosphere: unknown }).atmosphere,
    );
    assert.equal(resolvedMist.valleyMistAltitude, 18);
    assert.ok(
      Math.abs(resolvedMist.valleyMistDensity - 0.28 * 0.004) < 1e-9,
      `valleyMist.density ([0,1]) must scale to m^-1 extinction, got ${resolvedMist.valleyMistDensity}`,
    );
    scene.add(root);
    const cam = new THREE.PerspectiveCamera(46, 1.6, 0.25, 4000);
    const atmo = createAtmo(
      scene,
      { shadowMap: { enabled: false }, setClearColor: () => undefined },
      { quality: 'ultra' },
    );
    atmo.attach(root, cam);
    const sky = scene.getObjectByName('ashfoxWorldSky') as THREE.Mesh;
    const u = (sky.material as THREE.ShaderMaterial).uniforms;
    assert.equal(u.uCloudLayers?.value, 3);
    assert.equal(u.uCloudCover?.value, 0.58);
    assert.equal(u.uCloudAltitude?.value, 340);
    assert.equal(u.uMieHalo?.value, 0.42);
    assert.equal(u.uAlpenglow?.value, 0.75);
    assert.equal(bakeCount, 1, 'PMREM bakes once on initial attach');
    atmo.update(cam, 0.016);
    atmo.update(cam, 0.016);
    assert.equal(bakeCount, 1, 'PMREM never rebakes per frame');
    atmo.setStage(NIGHT, { bake: true });
    assert.equal(bakeCount, 2, 'PMREM rebakes once on stage change');
    atmo.setStage(NIGHT, { bake: true });
    assert.equal(bakeCount, 2, 'PMREM skips rebake when stage is unchanged');
    const palette = {
      ...NIGHT,
      skyColor: '#223344',
      horizonColor: '#445566',
      fogColor: '#667788',
    };
    atmo.setStage(palette, { bake: true });
    assert.equal(bakeCount, 3, 'changed palette with the same stage name rebakes');
    atmo.setStage(palette, { bake: true, weatherMultiplier: 2 });
    assert.equal(bakeCount, 3, 'weather density is not a sky bake input');
    root.userData.worldMeta.atmosphere.clouds.altitude = 500;
    atmo.setStage(palette, { bake: true });
    assert.equal(bakeCount, 4, 'changed cloud altitude rebakes');
    atmo.dispose();
  } finally {
    THREE.CubeCamera.prototype.update = origCubeUpdate;
    THREE.PMREMGenerator.prototype.fromCubemap = origFromCubemap;
  }
};

const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
const pending = run();
if (Array.isArray(bucket)) bucket.push(pending);
else
  pending.catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });

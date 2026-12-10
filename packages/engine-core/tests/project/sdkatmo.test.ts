import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import * as THREE from 'three';
import { generateAllRuntimeSdks, type SdkManifestInput } from '../../src';
import {
  WORLD_ATMO_TUNING,
  WORLD_GRADE_FRAGMENT_GLSL,
  WORLD_SKY_FRAGMENT_GLSL,
  WORLD_WATER_TUNING,
} from '../../src/exports/worldSdk';
import {
  SDK_DEFAULT_ATMO_TUNING,
  SDK_DEFAULT_WATER_TUNING,
} from '../../../../library/sdk/three/v185/tuning';
import { formatShaderFloat } from '../../src/settings';
import { WORLD_WIRE_FIXTURE } from './worldwirefix';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

const MANIFEST: SdkManifestInput = {
  name: 'atmo_parity',
  assets: [{ id: 'world.alpine', kind: 'world', path: 'worlds/alpine.world.json' }],
};

const run = async (): Promise<void> => {
  assert.ok(Object.isFrozen(WORLD_ATMO_TUNING), 'WORLD_ATMO_TUNING must be frozen');

  const sdks = generateAllRuntimeSdks(MANIFEST);
  const threeTs = sdks.three[0]!.content;
  const csRuntime = sdks.unity.find((f) => f.fileName === 'AshfoxRuntime.cs')!.content;
  const csSkyShader = sdks.unity.find((f) => f.fileName === 'AshfoxWorldSky.shader')!.content;
  const gdRuntime = sdks.godot.find((f) => f.fileName === 'ashfox_runtime.gd')!.content;
  const gdSkyShader = sdks.godot.find((f) => f.fileName === 'ashfox_world_sky.gdshader')!.content;

  // 1. Cross-engine sky, cloud, Rayleigh/Mie, CSM, AO, bloom & ACES parity
  for (const [name, skySrc] of [
    ['three', WORLD_SKY_FRAGMENT_GLSL],
    ['unity', csSkyShader],
    ['godot', gdSkyShader],
  ] as const) {
    for (const val of [
      WORLD_ATMO_TUNING.rayleighZenithPower,
      WORLD_ATMO_TUNING.horizonHazeFalloff,
      WORLD_ATMO_TUNING.mieAnisotropy,
      WORLD_ATMO_TUNING.cloudLayer1Scale,
      WORLD_ATMO_TUNING.cloudLayer2Scale,
      WORLD_ATMO_TUNING.cloudWarmTopMix,
      WORLD_ATMO_TUNING.sunDiscIntensity,
    ]) {
      assert.ok(
        skySrc.includes(formatShaderFloat(val)),
        `${name} sky shader must interpolate ${formatShaderFloat(val)} from WORLD_ATMO_TUNING`,
      );
    }
    assert.match(skySrc, /cumulus/, `${name} sky shader implements multi-layer cumulus clouds`);
    assert.match(skySrc, /ashfoxHgPhase\(/, `${name} sky shader implements Mie HG phase`);
  }

  assert.match(threeTs, /createAshfoxWorldAtmosphere/);
  assert.match(threeTs, /createAshfoxWorldPost/);
  assert.match(threeTs, /ACESFilmicToneMapping/);
  assert.doesNotMatch(threeTs, /EffectComposer|GTAOPass|UnrealBloomPass|OutputPass/);
  assert.match(threeTs, /ashfoxAcesFilmic/);
  assert.match(threeTs, /ashfoxLinearToSrgb/);
  assert.match(threeTs, /new CSM\(/);
  assert.match(threeTs, /vAshfoxAerial/);

  assert.match(csRuntime, /ConfigureWorldAtmosphere/);
  assert.match(csRuntime, /ConfigureWorldPostVolume/);
  assert.match(csRuntime, /GetField\("components"\)/);
  assert.match(csRuntime, /QualitySettings\.shadowCascades/);
  assert.match(csRuntime, /AmbientMode\.Trilight/);
  assert.match(csRuntime, /Tonemapping.*ACES/s);

  assert.match(gdRuntime, /func configure_world_atmosphere\(/);
  assert.match(gdRuntime, /SHADOW_PARALLEL_2_SPLITS/);
  assert.match(gdRuntime, /TONE_MAPPER_ACES/);
  assert.match(gdRuntime, /fog_aerial_perspective/);
  assert.match(gdRuntime, /ssao_enabled = true/);
  assert.match(gdRuntime, /glow_enabled = true/);

  // 1b. 4-way tuning SSOT parity across engine-core, Three SDK, Unity SDK, and Godot SDK (#091)
  for (const [k, v] of Object.entries(SDK_DEFAULT_ATMO_TUNING)) {
    assert.deepEqual(
      v,
      (WORLD_ATMO_TUNING as unknown as Record<string, unknown>)[k],
      `SDK_DEFAULT_ATMO_TUNING.${k} must match WORLD_ATMO_TUNING`,
    );
  }
  for (const [k, v] of Object.entries(SDK_DEFAULT_WATER_TUNING)) {
    assert.deepEqual(
      v,
      (WORLD_WATER_TUNING as unknown as Record<string, unknown>)[k],
      `SDK_DEFAULT_WATER_TUNING.${k} must match WORLD_WATER_TUNING`,
    );
  }
  const gdAtmo = sdks.godot.find((f) => f.fileName === 'ashfox_runtime.gd')!.content;
  assert.ok(gdAtmo.includes(String(WORLD_ATMO_TUNING.csmMaxFar)));
  assert.ok(gdAtmo.includes(String(WORLD_WATER_TUNING.reflMaxResolutionPx)));
  assert.ok(csRuntime.includes(`${WORLD_ATMO_TUNING.csmMaxFar}f`));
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
  assert.match(renderWorldSrc, /library\/sdk\/three\/v185\/worldAtmo/);
  assert.match(renderWorldSrc, /library\/sdk\/three\/v185\/worldPost/);
  assert.match(renderWorldSrc, /library\/sdk\/three\/v185\/worldWaterMount/);
  assert.match(WORLD_GRADE_FRAGMENT_GLSL, /uVibrance/);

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
  const createAtmo = mod.exports.createAshfoxWorldAtmosphere as (
    scene: THREE.Scene,
    renderer?: Record<string, unknown>,
  ) => {
    attach(root: THREE.Object3D, camera?: THREE.Camera): void;
    detach(): void;
    setEnabled(next: boolean): boolean;
    update(camera?: THREE.Camera, delta?: number): void;
    getWaterEnv(): { fogDensity: number; sunDir: THREE.Vector3 };
    dispose(): void;
  };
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
  const origFromScene = THREE.PMREMGenerator.prototype.fromScene;
  THREE.PMREMGenerator.prototype.fromScene = () =>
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
  } finally {
    THREE.PMREMGenerator.prototype.fromScene = origFromScene;
  }
  origEnv.dispose();
  verifyLegacyAtmoTuningInput(mod.exports);
  await verifyDisableAtmosphereOpt(mod.exports);
};

/**
 * Pre-#356 callers pass atmosphere tuning without `cloudShadeMix`; the sky shader
 * header must fall back to the canonical spec default instead of emitting
 * `#define ASHFOX_CLOUD_SHADE_MIX undefined`, while explicit overrides win.
 */
const verifyLegacyAtmoTuningInput = (exportsObj: Record<string, unknown>): void => {
  const createAtmo = exportsObj.createAshfoxWorldAtmosphere as (
    scene: THREE.Scene,
    renderer?: Record<string, unknown>,
    options?: { tuning?: Record<string, unknown> },
  ) => { dispose(): void };
  const buildHeader = exportsObj.buildSkyTuningHeader as (t: Record<string, unknown>) => string;
  const normalize = exportsObj.normalizeAshfoxAtmoTuning as (
    t?: Record<string, unknown>,
  ) => Record<string, unknown>;
  const { cloudShadeMix: canonical, ...legacy } = SDK_DEFAULT_ATMO_TUNING;
  assert.equal(canonical, 0.46);
  assert.equal(WORLD_ATMO_TUNING.cloudShadeMix, canonical);
  assert.equal('cloudShadeMix' in legacy, false);

  const skyFragOf = (tuning: Record<string, unknown>): string => {
    const scene = new THREE.Scene();
    const atmo = createAtmo(scene, undefined, { tuning });
    const sky = scene.getObjectByName('ashfoxWorldSky') as THREE.Mesh | undefined;
    const frag = (sky?.material as THREE.ShaderMaterial | undefined)?.fragmentShader ?? '';
    atmo.dispose();
    return frag;
  };
  const shadeDefine = /^#define ASHFOX_CLOUD_SHADE_MIX (.+)$/m;

  const legacyFrag = skyFragOf(legacy);
  assert.equal(legacyFrag.match(shadeDefine)?.[1], formatShaderFloat(canonical));
  assert.doesNotMatch(legacyFrag, /#define \w+ (undefined|NaN)\b/);
  assert.equal(buildHeader(legacy).match(shadeDefine)?.[1], formatShaderFloat(canonical));
  assert.equal(normalize(legacy).cloudShadeMix, canonical);
  assert.equal(legacy.cloudCoverage, normalize(legacy).cloudCoverage);
  assert.equal(normalize().cloudShadeMix, canonical);

  const override = { ...legacy, cloudShadeMix: 0.31 };
  assert.equal(skyFragOf(override).match(shadeDefine)?.[1], '0.31');
  assert.equal(buildHeader(override).match(shadeDefine)?.[1], '0.31');
  assert.equal(normalize(override), override, 'explicit tuning is passed through unchanged');
  const zero = { ...legacy, cloudShadeMix: 0 };
  assert.equal(buildHeader(zero).match(shadeDefine)?.[1], '0.0');
};

const verifyDisableAtmosphereOpt = async (exportsObj: Record<string, unknown>): Promise<void> => {
  const createRt = exportsObj.createAshfoxRuntime as (opts: {
    scene: THREE.Scene;
    loader: { loadAsync: (u: string) => Promise<{ scene: THREE.Group; animations: [] }> };
    renderer: Record<string, unknown>;
    manifest: { name: string; assets: unknown[] };
  }) => {
    loadWorld: (
      id: string,
      opts: Record<string, unknown>,
    ) => Promise<{
      atmosphere?: unknown;
      dispose: () => void;
    }>;
    dispose: () => void;
  };
  const rtScene = new THREE.Scene();
  const hGroup = new THREE.Group();
  hGroup.add(new THREE.Mesh(new THREE.BoxGeometry(4, 1, 4), new THREE.MeshStandardMaterial()));
  const fakeRenderer = {
    setClearColor: () => undefined,
    toneMapping: THREE.NoToneMapping,
    toneMappingExposure: 1,
  };
  const rt = createRt({
    scene: rtScene,
    loader: { loadAsync: async () => ({ scene: hGroup, animations: [] }) },
    renderer: fakeRenderer,
    manifest: { name: 'test', assets: [] },
  });
  const worldManifest = {
    ...WORLD_WIRE_FIXTURE,
    id: 'test_world',
    size: 64,
    chunkSize: 64,
    chunksPerAxis: 1,
    horizonFile: 'horizon.glb',
    chunks: [],
    worldState: {
      defaultStage: 'noon',
      timeStages: [],
      weatherPresets: [],
    },
  };
  const world = await rt.loadWorld('test_world', {
    manifest: worldManifest,
    enableAtmosphere: false,
    renderer: fakeRenderer,
  });
  assert.equal(world.atmosphere, undefined);
  world.dispose();
  rt.dispose();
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

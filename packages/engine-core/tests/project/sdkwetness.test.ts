import { queryChunkWetExposure } from '../../../../library/sdk/spec/wetness';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { generateAllRuntimeSdks } from '../../src';
import {
  emitShaderCore,
  spliceGeneratedBlocks,
  type ShaderCoreModule,
} from '../../../../library/sdk/shader-core/emit';
import {
  DEFAULT_WETNESS_STATE,
  WetnessController,
  reflectionTierIndex,
  weatherRainTarget,
} from '../../../../library/sdk/spec';
import {
  LifeVehicles,
  applyDynamicWetExposure,
  createAshfoxRuntime,
  createAshfoxWaterMaterial,
  createAshfoxWorldAtmosphere,
  ensureInstancedWetExposureAttr,
  syncDynamicLifeWetExposure,
  type AshfoxWorldChunkHandle,
  type AshfoxWorldManifest,
} from '../../../../library/sdk/three/adapters/v185';
import { evaluateKernel } from '../support/glslkernel';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const readRepo = (rel: string): string => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
const coreSource = (module: ShaderCoreModule): string =>
  readRepo(`library/sdk/shader-core/${module}.core.glsl`);

// Evaluate the actual canonical and projected extinction function at two local clarity inputs.
{
  const args = [[0.8, 0.4, 0.2], [0.2, 0.1, 0.05], 0.5] as const;
  for (const source of [
    coreSource('waterOptics'),
    readRepo('library/sdk/three/adapters/v185/shaders/worldWater.frag.glsl'),
    readRepo('library/sdk/godot/adapters/v4/shaders/ashfox_world_water.gdshader'),
    readRepo('library/sdk/unity/adapters/v6/shaders/AshfoxWorldWater.shader').replaceAll(
      'lerp(',
      'mix(',
    ),
  ]) {
    const opaque = evaluateKernel(source, 'ashfoxWaterExtinction', [
      ...args,
      0,
    ]) as readonly number[];
    const clear = evaluateKernel(source, 'ashfoxWaterExtinction', [
      ...args,
      1,
    ]) as readonly number[];
    for (let i = 0; i < 3; i++) {
      assert.ok(Math.abs(opaque[i]! - (args[0][i]! + args[1][i]!) * 0.5 * 1.35) < 1e-7);
      assert.ok(Math.abs(clear[i]! - (args[0][i]! + args[1][i]!) * 0.5 * 0.5) < 1e-7);
    }
  }
}

// 1. Canonical WetnessController physics & weather mapping (#362).
{
  assert.equal(weatherRainTarget('rain', 0.72), 0.72);
  assert.equal(weatherRainTarget('rain', 0), 1);
  const nonRain = ['clear', 'snowstorm', 'ashfall'].map((p) => weatherRainTarget(p, 0.7));
  assert.deepEqual(nonRain, [0, 0, 0]);
  assert.deepEqual(
    ['off', 'puddle_env', 'ssr'].map((t) => reflectionTierIndex(t as never)),
    [0, 1, 2],
  );

  const ctrl = new WetnessController();
  assert.deepEqual(ctrl.getState(), DEFAULT_WETNESS_STATE);
  assert.equal(ctrl.getRippleTime(), 0);
  ctrl.setTargetRain(weatherRainTarget('rain', 0.72));
  const early = ctrl.update(12);
  assert.ok(early.rainIntensity > 0.65 && early.surfaceWetness > 0.25);
  assert.ok(ctrl.getRippleTime() > 0, 'ripple time advances in rain');
  const soaked = ctrl.update(240);
  assert.ok(soaked.surfaceWetness > 0.95 && soaked.puddleCoverage > 0.5);
  ctrl.setTargetRain(weatherRainTarget('clear', 0));
  const drying = ctrl.update(45);
  assert.ok(drying.rainIntensity < 0.01);
  assert.ok(drying.surfaceWetness < soaked.surfaceWetness && drying.surfaceWetness > 0.4);
  assert.ok(drying.puddleCoverage > 0.4, 'puddles drain slower than surface wetness');
  const cl = ctrl.setWetness({
    rainIntensity: 9,
    surfaceWetness: -4,
    puddleCoverage: NaN,
    reflectionTier: 'ssr',
  });
  assert.deepEqual(
    [cl.rainIntensity, cl.surfaceWetness, cl.puddleCoverage, cl.reflectionTier],
    [1, 0, drying.puddleCoverage, 'ssr'],
  );
}

// 2. Direct GLSL kernel math: dry-mode invariance, indoor dry masking, eave gradient, wet darkening.
{
  const src = `${coreSource('noise')}\n${coreSource('wetness')}`;
  const dryMask = evaluateKernel(src, 'ashfoxWetSkyMask', [1.0, 0.0, 0.02]) as number;
  assert.equal(dryMask, 0, 'dry mode yields zero wet mask');
  const indoorMask = evaluateKernel(src, 'ashfoxWetSkyMask', [0.0, 1.0, 0.02]) as number;
  assert.equal(indoorMask, 0, 'indoor _SKY_EXPOSURE = 0 stays completely dry');
  const eaveMask = evaluateKernel(src, 'ashfoxWetSkyMask', [2 / 7, 1.0, 0.02]) as number;
  const openMask = evaluateKernel(src, 'ashfoxWetSkyMask', [1.0, 1.0, 0.02]) as number;
  assert.ok(eaveMask > 0 && eaveMask < openMask, 'eave exposure creates smooth damp gradient');
  assert.equal(openMask, 1);

  const puddleDry = evaluateKernel(src, 'ashfoxWetPuddleMask', [0.0, 0.85, 0.9, 1.0]) as number;
  const puddleWall = evaluateKernel(src, 'ashfoxWetPuddleMask', [1.0, 0.85, 0.9, 0.0]) as number;
  const puddleFlat = evaluateKernel(src, 'ashfoxWetPuddleMask', [1.0, 0.85, 0.9, 1.0]) as number;
  assert.equal(puddleDry, 0);
  assert.equal(puddleWall, 0, 'vertical walls never pool puddles');
  assert.ok(puddleFlat > 0.9, 'flat open cavities pool puddles');
}

// 3. Three.js global wetness shader chaining, Option (B) attribute separation & zero recompiles.
{
  const scene = new THREE.Scene();
  const root = new THREE.Group();
  const terrainGeo = new THREE.BoxGeometry(2, 1, 2);
  terrainGeo.setAttribute(
    '_sky_exposure',
    new THREE.BufferAttribute(new Float32Array(terrainGeo.attributes.position!.count).fill(0), 1),
  );
  const sharedMat = new THREE.MeshStandardMaterial({ name: 'world_terrain' });
  const indoorTerrain = new THREE.Mesh(terrainGeo, sharedMat);
  const openGeo = new THREE.BoxGeometry(2, 1, 2);
  const openTerrain = new THREE.Mesh(openGeo, sharedMat);

  const scatterGeo = new THREE.BoxGeometry(1, 1, 1);
  scatterGeo.setAttribute(
    'uv1',
    new THREE.BufferAttribute(new Float32Array(scatterGeo.attributes.position!.count * 2), 2),
  );
  const scatterMesh = new THREE.Mesh(
    scatterGeo,
    new THREE.MeshStandardMaterial({ name: 'world_scatter' }),
  );
  const vehicles = new LifeVehicles([
    {
      id: 'v1',
      kind: 'sedan',
      color: 0xcc3322,
      speedMps: 6,
      points: [
        [0, 0, 0],
        [20, 0, 0],
      ],
      stages: ['noon'],
    },
  ]);
  const vehicleMesh = vehicles.meshes[0]!;
  assert.ok(
    (vehicleMesh.material as THREE.MeshStandardMaterial).isMeshStandardMaterial,
    'worldVehicles upgraded to MeshStandardMaterial',
  );
  ensureInstancedWetExposureAttr(vehicleMesh);

  root.add(indoorTerrain, openTerrain, scatterMesh, vehicleMesh);
  scene.add(root);

  const atmo = createAshfoxWorldAtmosphere(scene);
  atmo.attach(root);
  atmo.setEnabled(true);

  const indoorMat = indoorTerrain.material as THREE.MeshStandardMaterial;
  const openMat = openTerrain.material as THREE.MeshStandardMaterial;
  const scatterMat = scatterMesh.material as THREE.MeshStandardMaterial;
  const vehMat = vehicleMesh.material as THREE.MeshStandardMaterial;

  assert.equal(indoorMat.defines?.ASHFOX_HAS_SKY_EXPOSURE, 1, 'indoor terrain binds _SKY_EXPOSURE');
  assert.equal(
    indoorMat.defines?.ASHFOX_HAS_SKY_ACCESS,
    undefined,
    '_SKY_ACCESS stays cave-only and is not set by _SKY_EXPOSURE',
  );
  assert.notEqual(indoorMat, openMat, 'shared material clones cleanly per exposure attribute');
  assert.equal(openMat.defines?.ASHFOX_HAS_SKY_EXPOSURE, undefined);
  assert.equal(scatterMat.defines?.ASHFOX_SCATTER_SKY_EXPOSURE, 1);
  assert.equal(vehMat.defines?.ASHFOX_HAS_INST_WET_EXPOSURE, 1);

  const compileOne = (mat: THREE.MeshStandardMaterial) => {
    const shader = {
      uniforms: {} as Record<string, { value: unknown }>,
      vertexShader: THREE.ShaderLib.standard.vertexShader,
      fragmentShader: THREE.ShaderLib.standard.fragmentShader,
    };
    mat.onBeforeCompile(
      shader as unknown as THREE.WebGLProgramParametersWithUniforms,
      {} as THREE.WebGLRenderer,
    );
    return shader;
  };

  const sIndoor = compileOne(indoorMat);
  const sScatter = compileOne(scatterMat);
  const sVeh = compileOne(vehMat);
  const sharedUniforms = atmo.getWetnessUniforms();

  for (const s of [sIndoor, sScatter, sVeh]) {
    for (const k of [
      'uAshfoxRainIntensity',
      'uAshfoxSurfaceWetness',
      'uAshfoxPuddleCoverage',
      'uAshfoxRippleTime',
      'uAshfoxReflectionTier',
    ] as const) {
      assert.equal(s.uniforms[k], sharedUniforms[k]);
    }
    assert.match(s.fragmentShader, /ashfoxWetSkyMask\(/);
    assert.match(s.fragmentShader, /ashfoxApplyWetnessPbr\(/);
    assert.match(s.fragmentShader, /ashfoxWetRippleNormal\(/);
    assert.ok(
      s.fragmentShader.indexOf('ashfoxApplyWetnessPbr(') <
        s.fragmentShader.indexOf('#include <lights_fragment_begin>'),
      'wetness modifies PhysicalMaterial before lights_fragment_begin',
    );
  }
  assert.match(sVeh.fragmentShader, /uVehLights/, 'vehicle shader chains cleanly with wetness');

  const [keyBefore, versionBefore] = [indoorMat.customProgramCacheKey(), indoorMat.version];
  atmo.setWetness({ rainIntensity: 0.9, surfaceWetness: 0.85, puddleCoverage: 0.6 });
  assert.deepEqual(
    [
      sharedUniforms.uAshfoxRainIntensity.value,
      sharedUniforms.uAshfoxSurfaceWetness.value,
      sharedUniforms.uAshfoxPuddleCoverage.value,
    ],
    [0.9, 0.85, 0.6],
  );
  assert.equal(indoorMat.customProgramCacheKey(), keyBefore, 'zero recompiles on setWetness');
  assert.equal(indoorMat.version, versionBefore, 'material.version unchanged');

  let openDisposed = 0;
  openMat.addEventListener('dispose', () => {
    openDisposed += 1;
  });
  atmo.dispose();
  assert.equal(openDisposed, 1, 'atmosphere owns and disposes generated wet material variant');
  vehicles.dispose();
  [terrainGeo, openGeo, scatterGeo].forEach((g) => g.dispose());
  [sharedMat, scatterMat].forEach((m) => m.dispose());
}

// 4. O(1) dynamic-entity roof occlusion (worldWetExposure.ts) with real wall + roof slab colliders.
{
  const manifest = { size: 64, chunkSize: 32 } as Pick<AshfoxWorldManifest, 'size' | 'chunkSize'>;
  const subCellIdx = 1 * 4 + 1;
  const subSpan = {
    cellIdx: subCellIdx,
    walkable: true,
    portal: false,
    road: false,
    skyAccess: 0.05,
    floorY: -10,
    ceilingY: -4,
  };
  const chunk = {
    cx: 1,
    cz: 1,
    meta: {
      cx: 1,
      cz: 1,
      boundsMin: [0, -16, 0],
      boundsMax: [32, 16, 32],
      heightMin: -16,
      heightMax: 16,
    },
    root: new THREE.Group(),
    boxColliders: [
      { min: [0, 4, 0], max: [10, 5, 10], kind: 'structure' },
      { min: [12, 3, 0], max: [18, 4, 6], kind: 'overhang' },
      { min: [20, 4, 0], max: [26, 5, 6], kind: 'bridge' },
      { min: [28, 0, 0], max: [29, 6, 1], kind: 'trunk' },
    ],
    subData: { subRes: 4, byCell: new Map([[subCellIdx, [subSpan]]]) },
  } as unknown as AshfoxWorldChunkHandle;

  const q = (x: number, y: number, z: number) => queryChunkWetExposure(chunk, manifest, x, y, z);
  assert.equal(q(5, 1, 5), 0, 'inside roofed structure is dry');
  assert.equal(q(5, 5.2, 5), 1, 'on top of roof is exposed');
  assert.equal(q(15, 1, 3), 0, 'deep under overhang is dry');
  const eave = q(12.15, 1, 3);
  assert.ok(eave > 0 && eave < 0.28, `overhang eave gradient: got ${eave}`);
  assert.equal(q(23, 1, 3), 0, 'under bridge is dry');
  assert.equal(q(23, 5.1, 3), 1, 'on top of bridge is exposed');
  assert.equal(q(28.5, 1, 0.5), 1, 'tree trunk does not shelter');
  assert.equal(q(10, -7, 10), 0, 'subterranean cave is dry');
  assert.equal(q(15, 1, 20), 1, 'open courtyard is exposed');

  const inst = new THREE.InstancedMesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshStandardMaterial(),
    2,
  );
  const m = new THREE.Matrix4();
  m.makeTranslation(5, 0.2, 5);
  inst.setMatrixAt(0, m);
  m.makeTranslation(15, 0.2, 20);
  inst.setMatrixAt(1, m);
  syncDynamicLifeWetExposure(inst, (x, y, z) => queryChunkWetExposure(chunk, manifest, x, y, z));
  const instAttr = inst.geometry.getAttribute(
    'aAshfoxWetExposure',
  ) as THREE.InstancedBufferAttribute;
  assert.equal(instAttr.getX(0), 0, 'indoor NPC/vehicle instance stays dry');
  assert.equal(instAttr.getX(1), 1, 'outdoor NPC/vehicle instance glistens');

  const armorPiece = new THREE.Mesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshStandardMaterial(),
  );
  applyDynamicWetExposure(armorPiece, 0);
  const armorRef = (armorPiece.userData as { __ashfoxEntityWetExposureRef?: { value: number } })
    .__ashfoxEntityWetExposureRef;
  assert.equal(armorRef?.value, 0, 'equipped armor indoors stays dry');
  assert.equal(armorPiece.geometry.getAttribute('_sky_exposure'), undefined, 'geometry untouched');
  applyDynamicWetExposure(armorPiece, 1);
  assert.equal(armorRef?.value, 1, 'equipped armor outdoors glistens');
  [inst.geometry, armorPiece.geometry].forEach((g) => g.dispose());
  [inst.material as THREE.Material, armorPiece.material as THREE.Material].forEach((mt) =>
    mt.dispose(),
  );
}

// 5. Water-rain coupling: live uSkyIrradiance, uDaylight, uRainIntensity, uWetness & vSkyExposure fallback.
{
  const waterGeo = new THREE.PlaneGeometry(4, 4);
  const plainWater = createAshfoxWaterMaterial(
    new Set([new THREE.Mesh(waterGeo, new THREE.MeshStandardMaterial())]),
  );
  assert.equal(plainWater.uniforms.uHasSkyExposure!.value, 0);
  assert.equal(plainWater.uniforms.uRainIntensity!.value, 0);
  assert.equal(plainWater.uniforms.uWetness!.value, 0);
  assert.equal(plainWater.uniforms.uDaylight!.value, 1);
  assert.ok(plainWater.uniforms.uSkyIrradiance!.value instanceof THREE.Color);
  assert.match(
    plainWater.vertexShader,
    /vSkyExposure = uHasSkyExposure > 0\.5 \? clamp\(_sky_exposure, 0\.0, 1\.0\) : vSkyAccess;/,
  );
  assert.match(plainWater.fragmentShader, /ashfoxWetSkyMask\(vSkyExposure, uRainIntensity,/);
  assert.match(plainWater.fragmentShader, /ashfoxWetRippleNormal\(/);

  waterGeo.setAttribute(
    '_sky_exposure',
    new THREE.BufferAttribute(new Float32Array(waterGeo.attributes.position!.count).fill(0), 1),
  );
  const maskedWater = createAshfoxWaterMaterial(
    new Set([new THREE.Mesh(waterGeo, new THREE.MeshStandardMaterial())]),
  );
  assert.equal(maskedWater.uniforms.uHasSkyExposure!.value, 1);
  plainWater.dispose();
  maskedWater.dispose();
  waterGeo.dispose();
}

// 6. 3-engine byte-for-byte shader-core/wetness parity & runtime API surface.
{
  const WET_SHADERS = [
    ['library/sdk/three/adapters/v185/shaders/worldAerial.glsl', 'glsl'],
    ['library/sdk/three/adapters/v185/shaders/worldWater.frag.glsl', 'glsl'],
    ['library/sdk/godot/adapters/v4/shaders/ashfox_terrain_arr.gdshader', 'gdshader'],
    ['library/sdk/godot/adapters/v4/shaders/ashfox_world_scatter.gdshader', 'gdshader'],
    ['library/sdk/godot/adapters/v4/shaders/ashfox_world_foliage.gdshader', 'gdshader'],
    ['library/sdk/godot/adapters/v4/shaders/ashfox_world_water.gdshader', 'gdshader'],
    ['library/sdk/godot/adapters/v4/shaders/ashfox_crowd_skin.gdshader', 'gdshader'],
    ['library/sdk/unity/adapters/v6/shaders/AshfoxWorldTerrainArray.shader', 'hlsl'],
    ['library/sdk/unity/adapters/v6/shaders/AshfoxWorldFoliageMask.shader', 'hlsl'],
    ['library/sdk/unity/adapters/v6/shaders/AshfoxWorldLeafBlock.shader', 'hlsl'],
    ['library/sdk/unity/adapters/v6/shaders/AshfoxWorldWater.shader', 'hlsl'],
    ['library/sdk/unity/adapters/v6/shaders/AshfoxCrowdSkin.shader', 'hlsl'],
  ] as const;

  for (const [rel, dialect] of WET_SHADERS) {
    const src = readRepo(rel);
    assert.match(src, /\/\/ @ashfox:generated-start wetness\n/, `${rel} embeds wetness`);
    assert.equal(
      spliceGeneratedBlocks(src, (module) => emitShaderCore(module, coreSource(module), dialect)),
      src,
      `${rel} generated wetness block is byte-identical to shader-core`,
    );
    const authored = src.replace(
      /\/\/ @ashfox:generated-start (\w+)[\s\S]*?\/\/ @ashfox:generated-end \1/g,
      '',
    );
    assert.match(authored, /\bashfoxWetSkyMask\(/, `${rel} consumes ashfoxWetSkyMask`);
  }

  const sdks = generateAllRuntimeSdks(['world.demo']);
  const byName = (list: readonly { fileName: string; content: string }[], name: string) =>
    list.find((f) => f.fileName === name)!.content;
  const [threeTs, gdRuntime, csRuntime] = [
    byName(sdks.three, 'ashfox-three.ts'),
    byName(sdks.godot, 'ashfox_runtime.gd'),
    byName(sdks.unity, 'AshfoxRuntime.cs'),
  ];
  assert.ok(/\bsetWetness\(/.test(threeTs) && /\bgetWetness\b/.test(threeTs));
  assert.ok(/\bfunc set_wetness\(/.test(gdRuntime) && /\bfunc get_wetness\(/.test(gdRuntime));
  assert.ok(
    /\bpublic AshfoxWetnessState SetWetness\(/.test(csRuntime) &&
      /\bpublic AshfoxWetnessState GetWetness\(/.test(csRuntime),
  );
}

// 8. End-to-end AshfoxWorldHandle rain cycle, water coupling, and roof-occlusion query.
const testWorldRainCycle = async (): Promise<void> => {
  const scene = new THREE.Scene();
  const waterGeo = new THREE.PlaneGeometry(4, 4).rotateX(-Math.PI / 2).translate(0, 2, 0);
  const makeGroup = (water: boolean): THREE.Group => {
    const g = new THREE.Group();
    const m = new THREE.Mesh(
      water ? waterGeo.clone() : new THREE.BoxGeometry(2, 1, 2),
      new THREE.MeshStandardMaterial(water ? { name: 'world_water' } : undefined),
    );
    if (water) m.userData.ashfoxRole = 'water';
    g.add(m);
    return g;
  };
  const runtime = createAshfoxRuntime({
    scene,
    loader: {
      loadAsync: async (url: string) => ({
        scene: makeGroup(url.includes('horizon')),
        animations: [],
      }),
    } as never,
  });
  const mkWeather = (
    preset: string,
    fogMultiplier: number,
    windSpeed: number,
    precipIntensity: number,
  ) => ({
    preset,
    climates: ['temperate'],
    fogMultiplier,
    windSpeed,
    precipIntensity,
  });
  const manifest = {
    schemaVersion: 2,
    id: 'wet_test',
    size: 64,
    chunkSize: 32,
    chunksPerAxis: 2,
    heightMin: 0,
    heightMax: 16,
    seaLevel: 2,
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
      weatherPresets: [mkWeather('clear', 1, 2, 0), mkWeather('rain', 1.6, 7, 0.72)],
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
        boxColliders: [{ min: [4, 4, 4], max: [12, 5, 12], kind: 'structure' }],
      },
    ],
  } as unknown as AshfoxWorldManifest;
  const world = await runtime.loadWorld('wet_test', { manifest, streamSidecars: false });
  world.attachAtmosphere();
  await world.loadChunk(1, 1);
  assert.equal(world.getWetness().rainIntensity, 0);
  assert.equal(world.queryWetExposureAt(8, 1, 8), 0, 'structure shelters dynamic entity');
  assert.equal(world.queryWetExposureAt(20, 1, 20), 1, 'open ground is exposed');
  assert.equal(world.setWeather('rain')?.preset, 'rain');
  world.update(20);
  const raining = world.getWetness();
  assert.ok(raining.rainIntensity > 0.65 && raining.surfaceWetness > 0.35);
  const waterUniforms = ((world.horizon.children[0] as THREE.Mesh).material as THREE.ShaderMaterial)
    .uniforms;
  assert.equal(waterUniforms.uRainIntensity!.value, raining.rainIntensity);
  assert.equal(waterUniforms.uWetness!.value, raining.surfaceWetness);
  assert.equal(world.atmosphere!.getWetnessUniforms().uAshfoxShoreRange.value.z, 1);
  world.setWetness({ surfaceWetness: 0.95, puddleCoverage: 0.7, reflectionTier: 'ssr' });
  assert.equal(world.getWetness().reflectionTier, 'ssr');
  world.setWeather('clear');
  world.update(45);
  assert.ok(world.getWetness().rainIntensity < 0.01 && world.getWetness().surfaceWetness < 0.9);
  world.dispose();
  runtime.dispose();
  waterGeo.dispose();
};

const pending = testWorldRainCycle().then(() =>
  console.log(
    'sdkwetness: 3-engine global rain wetness, roof occlusion, water coupling & scatter exposure ok',
  ),
);
(
  globalThis as typeof globalThis & { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(pending);

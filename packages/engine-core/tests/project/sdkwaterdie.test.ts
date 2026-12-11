import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import * as THREE from 'three';
import { WORLD_WATER_FRAGMENT_GLSL, WORLD_WATER_VERTEX_GLSL, generateRuntimeSdk } from '../../src';
import { WORLD_WATER_TUNING, formatShaderFloat } from '../../src/settings';
import { gameWireFixture, type RuntimeManifestFixture } from '../support/gamewire';
import { testWorldWater } from '../support/look';

const smoothstep = (edge0: number, edge1: number, x: number): number => {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
};

const evalRestrainedFoam = (
  depth: number,
  flowSpd: number,
  surfSlope: number,
  isVert: number,
  foamStrength = WORLD_WATER_TUNING.defaultFoamStrength,
  shoreLace = 0.7,
  rapidNoise = 0.7,
): { readonly foam: number; readonly opacity: number } => {
  const T = WORLD_WATER_TUNING;
  const fallMask = smoothstep(T.fallVertMin, T.fallVertMax, isVert);
  const rapidGate = Math.max(
    smoothstep(T.rapidsSlopeMin, T.rapidsSlopeMax, surfSlope),
    smoothstep(T.rapidsFlowMin, T.rapidsFlowMax, flowSpd),
  );
  const rapidIntensity = rapidGate * (1 - fallMask);
  const rapidsFoam =
    rapidIntensity * smoothstep(T.rapidsThresholdMin, T.rapidsThresholdMax, rapidNoise);
  const shoreBand = 1 - smoothstep(0, T.shoreFoamMaxDepth, depth);
  const shoreEdge = (1 - Math.max(0, Math.min(1, depth / T.shoreFoamMaxDepth))) * T.shoreEdgeBias;
  const shoreFoam =
    shoreBand * smoothstep(T.shoreThresholdMin, T.shoreThresholdMax, shoreLace + shoreEdge);
  const fallFoam = fallMask * (T.fallBaseWeight + T.fallStreakWeight * 0.5);
  const foamScale = Math.max(foamStrength, 0) / T.defaultFoamStrength;
  const foam = Math.max(0, Math.min(1, Math.max(shoreFoam, rapidsFoam, fallFoam) * foamScale));
  return { foam, opacity: foam * T.peakFoamOpacity };
};

const MANIFEST: RuntimeManifestFixture = {
  name: 'lifecycle_water_demo',
  assets: [
    {
      id: 'creature.scout',
      kind: 'model',
      model: 'models/scout.glb',
      colliders: {
        profile: 'creature',
        aabb: { min: [-0.5, 0, -0.5], max: [0.5, 1.8, 0.5] },
        colliders: [],
        hitzones: [
          {
            id: 'head',
            bone: 'head',
            shape: 'box',
            multiplier: 2.0,
            tag: 'headshot',
            center: [0, 1.5, 0],
            localCenter: [0, 0, 0],
            size: [0.4, 0.4, 0.4],
          },
        ],
      },
      damageState: { state: 'intact', baseId: 'scout' },
    },
    {
      id: 'creature.scout_damaged',
      kind: 'model',
      model: 'models/scout_damaged.glb',
      damageState: { state: 'damaged', baseId: 'scout' },
    },
    { id: 'world.valley', kind: 'world', meta: 'worlds/valley.world.json' },
  ],
};

const compileThreeSdk = async () => {
  const sdk = generateRuntimeSdk(
    'three',
    MANIFEST.assets.map((asset) => asset.id),
  )[0]!;
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-sdk-life-'));
  const filePath = path.join(temp, 'ashfox-three.mjs');
  const transpiled = ts.transpileModule(sdk.content, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      strict: true,
    },
  });
  const req = createRequire(__filename);
  const rewritten = transpiled.outputText.replace(/['"]three([^'"]*)['"]/g, (_, sub: string) =>
    JSON.stringify(req.resolve(`three${sub}`)),
  );
  fs.writeFileSync(filePath, rewritten);
  return {
    mod: await import(filePath),
    cleanup: () => fs.rmSync(temp, { recursive: true, force: true }),
  };
};

const makeActorGroup = (
  rootName: string,
): { group: THREE.Group; deathClip: THREE.AnimationClip } => {
  const group = new THREE.Group();
  const rootBone = new THREE.Bone();
  rootBone.name = 'root';
  group.add(rootBone);
  const lod0 = new THREE.SkinnedMesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshStandardMaterial(),
  );
  lod0.name = `${rootName}_LOD0`;
  lod0.userData.ashfoxTier = 0;
  const lod1 = new THREE.SkinnedMesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshStandardMaterial(),
  );
  lod1.name = `${rootName}_LOD1`;
  lod1.userData.ashfoxTier = 1;
  lod0.bind(new THREE.Skeleton([rootBone]));
  lod1.bind(new THREE.Skeleton([rootBone]));
  const lod2 = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
  lod2.name = `${rootName}_LOD2`;
  lod2.userData.ashfoxTier = 2;
  const hitHead = new THREE.Object3D();
  hitHead.name = 'hitzone_head';
  group.add(lod0, lod1, lod2, hitHead);
  const track = new THREE.VectorKeyframeTrack('root.position', [0, 0.5], [0, 0, 0, 0, -0.5, 0]);
  return { group, deathClip: new THREE.AnimationClip('death', 0.5, [track]) };
};

const run = async (): Promise<void> => {
  // Three.js GLSL + Unity + Godot AAA shader parity & color-space gates
  assert.match(WORLD_WATER_FRAGMENT_GLSL, /#include <tonemapping_fragment>/);
  assert.match(WORLD_WATER_FRAGMENT_GLSL, /#include <colorspace_fragment>/);
  assert.match(WORLD_WATER_FRAGMENT_GLSL, /ashfoxGgxToksvigSpec\(N, V, L, ASHFOX_WATER_ROUGHNESS/);
  assert.match(WORLD_WATER_FRAGMENT_GLSL, /sampleRipple/);
  assert.match(WORLD_WATER_FRAGMENT_GLSL, /ashfoxWaterFoam\(/);
  assert.match(WORLD_WATER_FRAGMENT_GLSL, /isRapids/);
  assert.match(WORLD_WATER_FRAGMENT_GLSL, /uHasEnvMap/);
  assert.match(WORLD_WATER_VERTEX_GLSL, /shoreDamp/);
  assert.match(WORLD_WATER_VERTEX_GLSL, /_water_depth/);

  // Cross-engine tuning authority & restrained foam CI gates
  assert.ok(Object.isFrozen(WORLD_WATER_TUNING), 'WORLD_WATER_TUNING must be frozen');
  assert.ok(WORLD_WATER_TUNING.shoreFoamMaxDepth <= 0.14, 'shoreFoamMaxDepth <= 0.14');
  assert.ok(WORLD_WATER_TUNING.peakFoamOpacity <= 0.3, 'peakFoamOpacity <= 0.30');
  assert.ok(WORLD_WATER_TUNING.rapidsSlopeMin >= 0.18, 'rapidsSlopeMin >= 0.18');
  assert.ok(
    WORLD_WATER_TUNING.flowStrideMeters >= 6 && WORLD_WATER_TUNING.flowStrideMeters <= 8,
    '6-8m flow stride',
  );
  assert.ok(WORLD_WATER_TUNING.foamAlphaBoostMax < 0.5, 'foam alpha boost restrained');

  // Calm flat deep water (ocean/lakes/flat rivers) MUST yield foam === 0
  assert.equal(evalRestrainedFoam(0.5, 0, 0, 0).foam, 0, 'calm lake/ocean has zero foam');
  assert.equal(
    evalRestrainedFoam(0.2, 0, 0, 0, 2.0).foam,
    0,
    'deep water ignores foamStrength boost',
  );
  assert.equal(evalRestrainedFoam(0.5, 1.0, 0, 0).foam, 0, 'flat gentle river has zero foam');
  assert.equal(
    evalRestrainedFoam(0.5, 1.4, 0.12, 0).foam,
    0,
    'sub-threshold river slope has zero foam',
  );
  const shoreResult = evalRestrainedFoam(
    0.02,
    0,
    0,
    0,
    WORLD_WATER_TUNING.defaultFoamStrength,
    0.85,
  );
  assert.ok(shoreResult.foam > 0 && shoreResult.opacity <= WORLD_WATER_TUNING.peakFoamOpacity);

  // Equirectangular envMap gating across Three SDK source & render-core (no viewer privilege)
  const repoRoot = path.resolve(__dirname, '../../../..');
  const threeWaterSrc = fs.readFileSync(
    path.join(repoRoot, 'library/sdk/three/core/worldWater.ts'),
    'utf8',
  );
  const sdkWaterMountSrc = fs.readFileSync(
    path.join(repoRoot, 'library/sdk/three/core/worldWaterMount.ts'),
    'utf8',
  );
  assert.match(threeWaterSrc, /THREE\.EquirectangularReflectionMapping/);
  assert.match(sdkWaterMountSrc, /applyWaterEnvMap/);
  assert.equal(
    fs.existsSync(path.join(repoRoot, 'packages/render-core/src/worldWater.ts')),
    false,
    'render-core must not duplicate worldWater.ts',
  );
  assert.equal(
    fs.existsSync(path.join(repoRoot, 'scripts/landing/viewer/worldWater.js')),
    false,
    'viewer must not duplicate worldWater.js',
  );

  const unityFiles = generateRuntimeSdk(
    'unity',
    MANIFEST.assets.map((asset) => asset.id),
  );
  const csActor = unityFiles.find((f) => f.fileName === 'AshfoxAssetActor.cs')!.content;
  const csWorld = unityFiles.find((f) => f.fileName === 'AshfoxRuntime.cs')!.content;
  const csWaterShader = unityFiles.find((f) => f.fileName === 'AshfoxWorldWater.shader')!.content;
  assert.match(csActor, /public void Die\(/);
  assert.match(csActor, /public string LifecycleState/);
  assert.match(csWorld, /SetWaterMaterial/);
  assert.match(csWorld, /UpdateWater/);
  assert.doesNotMatch(csWorld, /SetWaterStyle|ActiveWaterStyle|_WaterMode|_ownedWaterMaterial/);
  assert.doesNotMatch(csWaterShader, /_WaterMode/);
  assert.match(csWaterShader, /_WaveHeight/);
  assert.match(csWaterShader, /_Refraction/);
  assert.match(csWaterShader, /_GodRayStrength/);
  assert.match(csWaterShader, /_UnderwaterClarity/);
  assert.match(csWaterShader, /TEXCOORD1/);
  assert.match(csWaterShader, /ashfoxGgxToksvigSpec\(NSparkle, V, L, ASHFOX_WATER_ROUGHNESS/);
  assert.match(csWaterShader, /sampleFlowNormals/);
  assert.match(csWaterShader, /rapidsFoam/);
  assert.match(csWaterShader, /_ShallowColor\.rgb/);
  assert.match(csWaterShader, /_DeepColor\.rgb/);
  assert.match(csWaterShader, /ashfoxWaterSunCaustics\(/);

  const godotFiles = generateRuntimeSdk(
    'godot',
    MANIFEST.assets.map((asset) => asset.id),
  );
  const gdActor = godotFiles.find((f) => f.fileName === 'ashfox_actor.gd')!.content;
  const gdRuntime = godotFiles.find((f) => f.fileName === 'ashfox_runtime.gd')!.content;
  const gdWaterShader = godotFiles.find(
    (f) => f.fileName === 'ashfox_world_water.gdshader',
  )!.content;
  assert.match(gdActor, /func die\(/);
  assert.match(gdActor, /var lifecycle_state: String = "alive"/);
  assert.match(gdRuntime, /func set_water_material\(/);
  assert.match(gdRuntime, /func update_water\(/);
  assert.doesNotMatch(gdRuntime, /set_water_style|active_water_style|water_mode/);
  assert.doesNotMatch(gdWaterShader, /water_mode/);
  assert.match(gdWaterShader, /wave_height/);
  assert.match(gdWaterShader, /refraction/);
  assert.match(gdWaterShader, /god_ray_strength/);
  assert.match(gdWaterShader, /underwater_clarity/);
  assert.match(gdWaterShader, /hint_depth_texture/);
  assert.match(
    gdWaterShader,
    /ashfoxGgxToksvigSpec\(n_sparkle, view_dir, l_dir, ASHFOX_WATER_ROUGHNESS/,
  );
  assert.match(gdWaterShader, /sample_flow_normals/);
  assert.match(gdWaterShader, /rapids_foam/);
  assert.match(gdWaterShader, /ashfoxWaterSunCaustics\(/);
  assert.match(gdWaterShader, /void vertex\(\)/);
  assert.doesNotMatch(WORLD_WATER_FRAGMENT_GLSL, /uMode|voxelMode/);

  // All 3 engine shaders interpolate constants from WORLD_WATER_TUNING and never feed streaks into foam
  for (const [name, shaderSrc] of [
    ['three', WORLD_WATER_FRAGMENT_GLSL],
    ['unity', csWaterShader],
    ['godot', gdWaterShader],
  ] as const) {
    for (const val of [
      WORLD_WATER_TUNING.contactFoamDepthM,
      WORLD_WATER_TUNING.planarValidMinM,
      WORLD_WATER_TUNING.planarValidMaxM,
      WORLD_WATER_TUNING.bloomSafeMaxLum,
      WORLD_WATER_TUNING.rapidsSlopeMin,
      WORLD_WATER_TUNING.rapidsFlowMin,
      WORLD_WATER_TUNING.cascadeCoreAlphaMin,
      WORLD_WATER_TUNING.cascadeCoreAlphaMax,
      WORLD_WATER_TUNING.snellCritCos,
      WORLD_WATER_TUNING.toksvigDistMeters,
    ]) {
      assert.ok(
        shaderSrc.includes(formatShaderFloat(val)),
        `${name} shader must interpolate ${formatShaderFloat(val)} from WORLD_WATER_TUNING`,
      );
    }
    assert.doesNotMatch(
      shaderSrc,
      /streaks\s*\*\s*0\.16/,
      `${name} must not feed streaks into foam`,
    );
  }

  const { mod, cleanup } = await compileThreeSdk();
  try {
    const intact = makeActorGroup('scout');
    const damaged = makeActorGroup('scout_damaged');
    const horizon = new THREE.Group();
    const terrainGeo = new THREE.PlaneGeometry(4, 4);
    terrainGeo.rotateX(-Math.PI / 2);
    const terrainMesh = new THREE.Mesh(terrainGeo, new THREE.MeshStandardMaterial());
    terrainMesh.name = 'horizon_terrain';
    const waterTex = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1);
    const waterMat = new THREE.MeshStandardMaterial({ name: 'world_water', normalMap: waterTex });
    const waterGeo = new THREE.PlaneGeometry(4, 4);
    waterGeo.rotateX(-Math.PI / 2);
    const waterMesh = new THREE.Mesh(waterGeo, waterMat);
    waterMesh.name = 'horizon_water';
    horizon.add(terrainMesh, waterMesh);

    const loader = {
      setMeshoptDecoder: () => loader,
      loadAsync: async (url: string) => {
        if (url.includes('scout_damaged'))
          return { scene: damaged.group, animations: [damaged.deathClip] };
        if (url.includes('horizon')) return { scene: horizon, animations: [] };
        return { scene: intact.group, animations: [intact.deathClip] };
      },
    };
    const worldManifest = {
      schemaVersion: 2,
      id: 'valley',
      streaming: false,
      size: 64,
      chunkSize: 64,
      chunksPerAxis: 1,
      seaLevel: 0,
      heightMin: 0,
      heightMax: 10,
      horizonFile: 'horizon.glb',
      heightBin: {
        layout: 'column_top_u16',
        samplesPerAxis: 4,
        spacing: 16,
        decodeMin: 0,
        decodeMax: 10,
      },
      chunks: [
        {
          cx: 0,
          cz: 0,
          boundsMin: [-32, 0, -32],
          boundsMax: [32, 10, 32],
          heightMin: 0,
          heightMax: 10,
        },
      ],
    };

    const runtime = mod.createAshfoxRuntime({
      scene: new THREE.Scene(),
      manifest: gameWireFixture(MANIFEST.assets),
      loader,
    });

    // 1. World AAA unified water shader mounts cleanly and supports custom materials
    const world = await runtime.loadWorld('world.valley', {
      manifest: worldManifest,
      streamSidecars: false,
    });
    const worldWaterMesh = world.horizon.getObjectByName('horizon_water') as THREE.Mesh;
    const shaderWaterMat = worldWaterMesh.material as THREE.ShaderMaterial;
    assert.ok(shaderWaterMat.isShaderMaterial, 'default world mounts AAA ShaderMaterial');
    assert.equal(shaderWaterMat.uniforms.uMode, undefined, 'no discrete uMode branch');
    world.updateWater(1.0);
    assert.ok(shaderWaterMat.uniforms.uTime!.value >= 0.99);

    // PMREM CubeUV textures must NEVER bind to uEnvMap; only EquirectangularReflectionMapping binds
    const cubeUvTex = new THREE.DataTexture(new Uint8Array([255, 0, 255, 255]), 1, 1);
    cubeUvTex.mapping = THREE.CubeUVReflectionMapping;
    mod.applyWaterEnvMap(shaderWaterMat.uniforms, cubeUvTex);
    assert.equal(shaderWaterMat.uniforms.uHasEnvMap!.value, 0);
    assert.equal(shaderWaterMat.uniforms.uEnvMap!.value, null);

    const eqTex = new THREE.DataTexture(new Uint8Array([120, 180, 255, 255]), 1, 1);
    eqTex.mapping = THREE.EquirectangularReflectionMapping;
    mod.applyWaterEnvMap(shaderWaterMat.uniforms, eqTex);
    assert.equal(shaderWaterMat.uniforms.uHasEnvMap!.value, 1);
    assert.equal(shaderWaterMat.uniforms.uEnvMap!.value, eqTex);

    mod.applyWaterEnvMap(shaderWaterMat.uniforms, null);
    assert.equal(shaderWaterMat.uniforms.uHasEnvMap!.value, 0);
    assert.equal(shaderWaterMat.uniforms.uEnvMap!.value, null);

    const customMat = new THREE.ShaderMaterial({ uniforms: { uTime: { value: 0 } } });
    world.setWaterMaterial(customMat);
    assert.equal(worldWaterMesh.material, customMat);
    world.updateWater(0.5);
    assert.ok(customMat.uniforms.uTime.value > 1.4);

    // 1b. Manifest water[] + slim userData.ashfoxWater ({ bodyIndex, flowSpeed }) bind all shader uniforms
    const exportedHorizon = new THREE.Group();
    const expMat = new THREE.MeshStandardMaterial({
      name: 'world_water',
      userData: { ashfoxWater: { bodyIndex: 0, flowSpeed: 0 } },
    });
    const expWaterMesh = new THREE.Mesh(waterGeo, expMat);
    expWaterMesh.name = 'horizon_water';
    exportedHorizon.add(expWaterMesh);
    const expWorldManifest = {
      ...worldManifest,
      water: [
        {
          id: 'river_0',
          kind: 'river' as const,
          ...testWorldWater('sdkwaterdie.test.ts').presets.temperate_river,
          refractionStrength: 0.85,
          causticStrength: 0.9,
          foamStyle: 'none' as const,
          foamStrength: 0,
          waveScale: 1.6,
          clarity: 0.4,
          godRayStrength: 0.75,
          underwaterClarity: 0.55,
        },
      ],
    };
    const expWorld = await mod
      .createAshfoxRuntime({
        scene: new THREE.Scene(),
        manifest: gameWireFixture(MANIFEST.assets),
        loader: {
          setMeshoptDecoder: function () {
            return this;
          },
          loadAsync: async () => ({ scene: exportedHorizon, animations: [] }),
        },
      })
      .loadWorld('world.valley', { manifest: expWorldManifest, streamSidecars: false });
    const boundUniforms = (
      (expWorld.horizon.getObjectByName('horizon_water') as THREE.Mesh)
        .material as THREE.ShaderMaterial
    ).uniforms;
    assert.equal(boundUniforms.uFlowSpeed!.value, 0);
    assert.equal(boundUniforms.uClarity!.value, 0.4);
    assert.equal(boundUniforms.uWaveHeight!.value, 1.6);
    assert.equal(boundUniforms.uRefraction!.value, 0.85);
    assert.equal(boundUniforms.uFoamStrength!.value, 0);
    assert.equal(boundUniforms.uCausticsStrength!.value, 0.9);
    expWorld.dispose();

    // 2. setDamageState() rebuilds actor.lod cleanly
    const actor = await runtime.spawn('creature.scout', { world, position: [0, 2, 0] });
    const oldLod = actor.lod;
    assert.ok(oldLod instanceof THREE.LOD);
    await actor.setDamageState('damaged');
    assert.notEqual(actor.lod, oldLod);
    assert.ok(actor.lod instanceof THREE.LOD);

    // 3. Death lifecycle: alive -> dying -> dead -> despawning -> disposed
    assert.equal(actor.lifecycleState, 'alive');
    assert.equal(actor.getHitZone('head')?.id, 'head');
    let despawned = false;
    actor.die('death', {
      holdSeconds: 0.2,
      fadeSeconds: 0.2,
      sinkMeters: 0.8,
      onDespawn: () => {
        despawned = true;
      },
    });
    assert.equal(actor.lifecycleState, 'dying');
    assert.equal(actor.isDead, true);
    assert.equal(actor.getHitZone('head'), undefined, 'hitzones disabled on death');
    assert.equal(actor.play('death'), null, 'play ignored once dead');

    actor.update(0.6);
    assert.equal(actor.lifecycleState, 'dead');
    assert.equal(
      actor.lod?.levels.find((l: { object: THREE.Object3D }) => l.object.name.endsWith('_LOD2'))
        ?.distance,
      Infinity,
    );

    actor.update(0.25);
    assert.equal(actor.lifecycleState, 'despawning');
    actor.update(0.1);
    assert.ok(actor.root.position.y < 2.0, 'corpse sinks during despawn');
    actor.update(0.15);
    assert.equal(despawned, true);
    assert.equal(actor.lifecycleState, 'disposed');

    runtime.dispose();
  } finally {
    cleanup();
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

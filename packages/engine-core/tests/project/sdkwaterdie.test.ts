import { registerTest } from '../support/pending';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  bindWorldRootPom,
  mountAshfoxWorldWater as mountWorldWater,
  resolveAshfoxTerrainArray,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { WORLD_WATER_FRAGMENT_GLSL, generateRuntimeSdk } from '../../src';
import { computeUnderwaterBlend } from '../../src/exports/worldSdk';
import { WORLD_WATER_TUNING, formatShaderFloat } from '../../src/settings';
import { gameWireFixture, type RuntimeManifestFixture } from '../support/gamewire';
import { testWorldWater } from '../support/look';
import { loadThreeSdk } from './harness';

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

const loadWaterSdk = () =>
  loadThreeSdk<{
    createAshfoxRuntime: (opts: Record<string, unknown>) => any;
    applyWaterEnvMap: (
      uniforms: Record<string, THREE.IUniform>,
      envMap: THREE.Texture | null,
    ) => void;
  }>(MANIFEST.assets.map((asset) => asset.id));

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
  // Cross-engine tuning authority & shader constant interpolation contract.
  assert.ok(Object.isFrozen(WORLD_WATER_TUNING));
  assert.ok(WORLD_WATER_TUNING.shoreFoamMaxDepth <= 0.14);
  assert.ok(WORLD_WATER_TUNING.peakFoamOpacity <= 0.3);
  assert.ok(WORLD_WATER_TUNING.rapidsSlopeMin >= 0.18);
  assert.ok(WORLD_WATER_TUNING.flowStrideMeters >= 6 && WORLD_WATER_TUNING.flowStrideMeters <= 8);
  assert.ok(WORLD_WATER_TUNING.foamAlphaBoostMax < 0.5);

  const unityFiles = generateRuntimeSdk(
    'unity',
    MANIFEST.assets.map((asset) => asset.id),
  );
  const csWaterShader = unityFiles.find((f) => f.fileName === 'AshfoxWorldWater.shader')!.content;
  const godotFiles = generateRuntimeSdk(
    'godot',
    MANIFEST.assets.map((asset) => asset.id),
  );
  const gdWaterShader = godotFiles.find(
    (f) => f.fileName === 'ashfox_world_water.gdshader',
  )!.content;

  for (const [name, shaderSrc] of [
    ['three', WORLD_WATER_FRAGMENT_GLSL],
    ['unity', csWaterShader],
    ['godot', gdWaterShader],
  ] as const) {
    for (const val of [
      WORLD_WATER_TUNING.contactFoamDepthM,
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
  }

  // Underwater blend & 3-tier array POM binding (horizon excluded, LOD1/LOD2 upgraded, fail-closed relief depths).
  assert.equal(computeUnderwaterBlend(0.5, 2.0, false), 0);
  assert.equal(computeUnderwaterBlend(2.5, 2.0, true), 0);
  const midUw = computeUnderwaterBlend(1.98, 2.0, true);
  assert.ok(midUw > 0 && midUw < 1);
  assert.equal(computeUnderwaterBlend(1.5, 2.0, true), 1);

  assert.equal(WORLD_WATER_TUNING.pomFadeStartM, 5);
  assert.equal(WORLD_WATER_TUNING.pomFadeEndM, 10);
  assert.equal(WORLD_WATER_TUNING.pomMidTierMaxM, 120);

  const testRoot = new THREE.Group();
  const arrAtlas = new THREE.DataTexture(new Uint8Array(4).fill(128), 1, 1);
  arrAtlas.needsUpdate = true;
  const arrMeta = { cols: 1, rows: 1, tilePx: 1, pomDepthM: [0.03], layerCount: 1 };
  const hzOnlyMat = new THREE.MeshStandardMaterial({
    name: 'world_terrain_hz_only',
    map: arrAtlas,
  });
  hzOnlyMat.userData.ashfoxTerrainArray = arrMeta;
  assert.deepEqual(resolveAshfoxTerrainArray(hzOnlyMat, testRoot)?.pomDepthM, [0.03]);
  for (const invalid of [undefined, 0.03, [], [0.03, 0.03], [NaN], [0], [-0.1]]) {
    hzOnlyMat.userData.ashfoxTerrainArray = { ...arrMeta, pomDepthM: invalid };
    assert.throws(() => resolveAshfoxTerrainArray(hzOnlyMat, testRoot), /relief depths/);
  }
  hzOnlyMat.userData.ashfoxTerrainArray = arrMeta;
  const lod1OnlyMat = new THREE.MeshStandardMaterial({ name: 'world_terrain_lod1', map: arrAtlas });
  const lod2OnlyMat = new THREE.MeshStandardMaterial({ name: 'world_terrain_lod2', map: arrAtlas });
  lod1OnlyMat.userData.ashfoxTerrainArray = arrMeta;
  lod2OnlyMat.userData.ashfoxTerrainArray = arrMeta;
  const hzNode = new THREE.Group();
  hzNode.name = 'world_horizon';
  hzNode.userData.ashfoxRole = 'horizon';
  hzNode.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), hzOnlyMat));
  const lod1Node = new THREE.Group();
  lod1Node.name = 'c_0_0_LOD1';
  lod1Node.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), lod1OnlyMat));
  const lod2Node = new THREE.Group();
  lod2Node.name = 'c_0_0_LOD2';
  lod2Node.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), lod2OnlyMat));
  testRoot.add(hzNode, lod1Node, lod2Node);
  bindWorldRootPom(testRoot, testRoot);
  assert.equal((hzOnlyMat.userData as { __ashfoxPomTex?: unknown }).__ashfoxPomTex, undefined);
  for (const n of [lod1Node, lod2Node]) {
    const m = n.children[0] as THREE.Mesh;
    assert.ok(m.material instanceof THREE.MeshPhysicalMaterial);
    assert.ok(
      (m.material.userData as { __ashfoxTerrainArr?: unknown }).__ashfoxTerrainArr instanceof
        THREE.DataArrayTexture,
    );
  }

  // Underwater fog transition and restoration on camera exit.
  {
    const cam = new THREE.PerspectiveCamera(46, 1.5, 0.25, 1000);
    const uwScene = new THREE.Scene();
    const surfaceFog = new THREE.FogExp2('#cfe4f7', 0.0012);
    uwScene.fog = surfaceFog;
    const wg = new THREE.PlaneGeometry(40, 40);
    wg.rotateX(-Math.PI / 2);
    const wm = new THREE.Mesh(wg, new THREE.MeshStandardMaterial({ name: 'world_water' }));
    wm.name = 'horizon_water';
    wm.position.y = 2.0;
    const wRoot = new THREE.Group();
    wRoot.add(wm);
    uwScene.add(wRoot);
    const mounted = mountWorldWater(wRoot);
    const wMat = wm.material as unknown as THREE.ShaderMaterial;
    cam.position.set(0, 0.5, 0);
    cam.lookAt(0, 2, -2);
    cam.updateMatrixWorld(true);
    mounted.prepareCamera(uwScene, cam);
    assert.equal(wMat.uniforms.uIsUnderwater!.value, 1);
    assert.notEqual(uwScene.fog, surfaceFog);
    cam.position.set(0, 6, 10);
    cam.lookAt(0, 2, 0);
    cam.updateMatrixWorld(true);
    mounted.prepareCamera(uwScene, cam);
    assert.equal(uwScene.fog, surfaceFog);
    mounted.dispose();
    wg.dispose();
  }

  const mod = loadWaterSdk();
  {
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
      schemaVersion: 1,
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
  }
};

registerTest(run());

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import * as THREE from 'three';
import {
  WORLD_WATER_FRAGMENT_GLSL,
  WORLD_WATER_VERTEX_GLSL,
  generateRuntimeSdk,
  type SdkManifestInput,
} from '../../src';

const MANIFEST: SdkManifestInput = {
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
    { id: 'world.valley', kind: 'world', path: 'worlds/valley.world.json' },
  ],
};

const compileThreeSdk = async () => {
  const sdk = generateRuntimeSdk('three', MANIFEST)[0]!;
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
  const lod1 = new THREE.SkinnedMesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshStandardMaterial(),
  );
  lod1.name = `${rootName}_LOD1`;
  lod0.bind(new THREE.Skeleton([rootBone]));
  lod1.bind(new THREE.Skeleton([rootBone]));
  const lod2 = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
  lod2.name = `${rootName}_LOD2`;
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
  assert.match(WORLD_WATER_FRAGMENT_GLSL, /rSparkle.*0\.035/);
  assert.match(WORLD_WATER_FRAGMENT_GLSL, /sampleFlowNormals/);
  assert.match(WORLD_WATER_FRAGMENT_GLSL, /rapidsFoam/);
  assert.match(WORLD_WATER_FRAGMENT_GLSL, /uHasEnvMap/);
  assert.match(WORLD_WATER_VERTEX_GLSL, /shoreDamp/);
  assert.match(WORLD_WATER_VERTEX_GLSL, /_water_depth/);

  const unityFiles = generateRuntimeSdk('unity', MANIFEST);
  const csActor = unityFiles.find((f) => f.fileName === 'AshfoxAssetActor.cs')!.content;
  const csWorld = unityFiles.find((f) => f.fileName === 'AshfoxRuntime.cs')!.content;
  const csWaterShader = unityFiles.find((f) => f.fileName === 'AshfoxWorldWater.shader')!.content;
  assert.match(csActor, /public void Die\(/);
  assert.match(csActor, /public string LifecycleState/);
  assert.match(csWorld, /SetWaterStyle/);
  assert.match(csWorld, /SetWaterMaterial/);
  assert.match(csWorld, /UpdateWater/);
  assert.match(csWaterShader, /_WaterMode/);
  assert.match(csWaterShader, /TEXCOORD1/);
  assert.match(csWaterShader, /rSparkle.*0\.035/);
  assert.match(csWaterShader, /sampleFlowNormals/);
  assert.match(csWaterShader, /rapidsFoam/);
  assert.match(csWaterShader, /_ShallowColor\.rgb/);
  assert.match(csWaterShader, /_DeepColor\.rgb/);
  assert.match(csWaterShader, /lerp\(cA,\s*cB,\s*pBlend\)/);

  const godotFiles = generateRuntimeSdk('godot', MANIFEST);
  const gdActor = godotFiles.find((f) => f.fileName === 'ashfox_actor.gd')!.content;
  const gdRuntime = godotFiles.find((f) => f.fileName === 'ashfox_runtime.gd')!.content;
  const gdWaterShader = godotFiles.find(
    (f) => f.fileName === 'ashfox_world_water.gdshader',
  )!.content;
  assert.match(gdActor, /func die\(/);
  assert.match(gdActor, /var lifecycle_state: String = "alive"/);
  assert.match(gdRuntime, /func set_water_style\(/);
  assert.match(gdRuntime, /func set_water_material\(/);
  assert.match(gdRuntime, /func update_water\(/);
  assert.match(gdWaterShader, /water_mode/);
  assert.match(gdWaterShader, /hint_depth_texture/);
  assert.match(gdWaterShader, /r_sparkle.*0\.035/);
  assert.match(gdWaterShader, /sample_flow_normals/);
  assert.match(gdWaterShader, /rapids_foam/);
  assert.match(gdWaterShader, /mix\(c_a,\s*c_b,\s*p_blend\)/);
  assert.match(gdWaterShader, /void vertex\(\)/);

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
      manifest: MANIFEST,
      loader,
    });

    // 1. World AAA shader defaults to realistic_stylized, toggles voxel_block, and supports custom materials
    const world = await runtime.loadWorld('world.valley', {
      manifest: worldManifest,
      streamSidecars: false,
    });
    assert.equal(world.waterStyle, 'realistic_stylized');
    const worldWaterMesh = world.horizon.getObjectByName('horizon_water') as THREE.Mesh;
    const shaderWaterMat = worldWaterMesh.material as THREE.ShaderMaterial;
    assert.ok(shaderWaterMat.isShaderMaterial, 'default world mounts AAA ShaderMaterial');
    assert.equal(shaderWaterMat.uniforms.uMode!.value, 0);
    world.updateWater(1.0);
    assert.ok(shaderWaterMat.uniforms.uTime!.value >= 0.99);
    world.setWaterStyle('voxel_block');
    assert.equal(world.waterStyle, 'voxel_block');
    assert.equal(shaderWaterMat.uniforms.uMode!.value, 1);

    const customMat = new THREE.ShaderMaterial({ uniforms: { uTime: { value: 0 } } });
    world.setWaterMaterial(customMat);
    assert.equal(worldWaterMesh.material, customMat);
    world.updateWater(0.5);
    assert.ok(customMat.uniforms.uTime.value > 1.4);

    // 1b. Exported water settings in userData.ashfoxWater bind all shader uniforms
    const exportedHorizon = new THREE.Group();
    const expMat = new THREE.MeshStandardMaterial({
      name: 'world_water',
      userData: {
        ashfoxWater: {
          style: 'voxel_block',
          flowSpeed: 0,
          clarity: 0.4,
          foamStrength: 0,
          causticsStrength: 0.9,
        },
      },
    });
    const expWaterMesh = new THREE.Mesh(waterGeo, expMat);
    expWaterMesh.name = 'horizon_water';
    exportedHorizon.add(expWaterMesh);
    const expWorld = await mod
      .createAshfoxRuntime({
        scene: new THREE.Scene(),
        manifest: MANIFEST,
        loader: {
          setMeshoptDecoder: function () {
            return this;
          },
          loadAsync: async () => ({ scene: exportedHorizon, animations: [] }),
        },
      })
      .loadWorld('world.valley', { manifest: worldManifest, streamSidecars: false });
    assert.equal(expWorld.waterStyle, 'voxel_block');
    const boundUniforms = (
      (expWorld.horizon.getObjectByName('horizon_water') as THREE.Mesh)
        .material as THREE.ShaderMaterial
    ).uniforms;
    assert.equal(boundUniforms.uMode!.value, 1);
    assert.equal(boundUniforms.uFlowSpeed!.value, 0);
    assert.equal(boundUniforms.uClarity!.value, 0.4);
    assert.equal(boundUniforms.uFoamStrength!.value, 0);
    assert.equal(boundUniforms.uCausticsStrength!.value, 0.9);
    expWorld.dispose();

    // 2. setDamageState() rebuilds actor.lod cleanly
    const actor = await runtime.spawn('creature.scout', { position: [0, 2, 0] });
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

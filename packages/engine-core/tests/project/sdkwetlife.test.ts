import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  createAshfoxRuntime,
  createAshfoxWorldAtmosphere,
  type AshfoxManifest,
  type AshfoxWorldManifest,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { checkCrowdWetTicks } from '../support/crowdedits';
import { gameWireFixture } from '../support/gamewire';

const compileMat = (mat: THREE.MeshStandardMaterial) => {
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

const mkWeather = (
  preset: string,
  fogMultiplier: number,
  windSpeed: number,
  precipIntensity: number,
) => ({
  preset,
  precipKind: preset === 'rain' ? 'rain' : 'none',
  climates: ['temperate'],
  fogMultiplier,
  windSpeed,
  precipIntensity,
});

const mkWorldManifest = (chunks: unknown[]): AshfoxWorldManifest =>
  ({
    schemaVersion: 1,
    id: 'wet_life_test',
    size: 64,
    chunkSize: 32,
    chunksPerAxis: 2,
    heightMin: 0,
    heightMax: 24,
    seaLevel: 2,
    horizonFile: 'world_horizon.glb',
    heightBin: {
      layout: 'column_top_u16',
      samplesPerAxis: 32,
      spacing: 1,
      decodeMin: 0,
      decodeMax: 24,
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
    chunks,
  }) as unknown as AshfoxWorldManifest;

// 1. Finding 7: Owned wet-exposure material variant reuse & automatic disposal (zero manual disposal).
{
  const scene = new THREE.Scene();
  const sharedMat = new THREE.MeshStandardMaterial({ name: 'world_terrain' });
  const mkPair = () => {
    const g = new THREE.Group();
    const gExp = new THREE.BoxGeometry(1, 1, 1);
    gExp.setAttribute('_sky_edge', new THREE.BufferAttribute(new Float32Array(24 * 4), 4));
    const gOpen = new THREE.BoxGeometry(1, 1, 1);
    g.add(new THREE.Mesh(gExp, sharedMat), new THREE.Mesh(gOpen, sharedMat));
    return g;
  };
  const atmo = createAshfoxWorldAtmosphere(scene);
  const root = new THREE.Group();
  scene.add(root);
  const c1 = mkPair();
  const c2 = mkPair();
  root.add(c1, c2);
  atmo.attach(root);
  atmo.setEnabled(true);
  const variant1 = (c1.children[1] as THREE.Mesh).material as THREE.MeshStandardMaterial;
  let disposed = 0;
  variant1.addEventListener('dispose', () => {
    disposed += 1;
  });
  const variant2 = (c2.children[1] as THREE.Mesh).material as THREE.MeshStandardMaterial;
  assert.equal(variant2, variant1, 'second chunk reuses existing owned wet variant (0 leaks)');
  atmo.releaseRoot(c1);
  assert.equal(disposed, 0, 'variant stays alive while chunk 2 still references it');
  atmo.releaseRoot(c2);
  assert.equal(disposed, 1, 'variant automatically disposes when last referencing chunk unloads');
  c1.removeFromParent();
  c2.removeFromParent();
  const reloaded = mkPair();
  root.add(reloaded);
  atmo.prepareRoot(reloaded);
  const recreated = (reloaded.children[1] as THREE.Mesh).material;
  assert.notEqual(
    recreated,
    variant1,
    'reload allocates a fresh variant after last owner unloaded',
  );
  atmo.releaseRoot(reloaded);
  atmo.dispose();
  sharedMat.dispose();
}

// 2. Findings 3 & 5: Runtime actor+armor isolation, BAT crowd, mixed per-mesh water unload/reload.
const testRuntimeWetLifecycle = async (): Promise<void> => {
  const scene = new THREE.Scene();
  const actorTplGeo = new THREE.BoxGeometry(0.6, 1.7, 0.6);
  const actorTplMat = new THREE.MeshStandardMaterial({ name: 'hero_mat' });
  const armorTplGeo = new THREE.BoxGeometry(0.4, 0.4, 0.4);
  const armorTplMat = new THREE.MeshStandardMaterial({ name: 'armor_mat' });

  const mkActorScene = (
    geo: THREE.BufferGeometry,
    mat: THREE.MeshStandardMaterial,
    withSocket: boolean,
  ) => {
    const g = new THREE.Group();
    g.add(new THREE.Mesh(geo, mat));
    if (withSocket) {
      const mount = new THREE.Object3D();
      mount.name = 'anchor_chest';
      g.add(mount);
    }
    return g;
  };
  const terrainMat = new THREE.MeshStandardMaterial({ name: 'world_terrain' });
  const mkWaterChunk = (hasExp: boolean) => {
    const g = new THREE.Group();
    const geo = new THREE.PlaneGeometry(4, 4);
    geo.rotateX(-Math.PI / 2);
    geo.translate(0, 2, 0);
    if (hasExp)
      geo.setAttribute(
        '_sky_edge',
        new THREE.BufferAttribute(
          new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]),
          4,
        ),
      );
    const m = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ name: 'world_water' }));
    m.userData.ashfoxRole = 'water';
    g.add(m);
    if (hasExp) {
      const cave = geo.clone();
      cave.setAttribute(
        '_sky_edge',
        new THREE.BufferAttribute(
          new Float32Array([0.03, 0, 0, 0, 0.03, 0, 0, 0, 0.03, 0, 0, 0, 0.03, 0, 0, 0]),
          4,
        ),
      );
      const caveWater = new THREE.Mesh(
        cave,
        new THREE.MeshStandardMaterial({ name: 'world_water' }),
      );
      caveWater.userData.ashfoxRole = 'water';
      g.add(caveWater);
      const indoor = new THREE.BoxGeometry();
      indoor.setAttribute('_sky_edge', new THREE.BufferAttribute(new Float32Array(24 * 4), 4));
      g.add(
        new THREE.Mesh(indoor, terrainMat),
        new THREE.Mesh(new THREE.BoxGeometry(), terrainMat),
      );
      const scatterGeo = new THREE.BoxGeometry(1, 1, 1);
      const scatter = new THREE.InstancedMesh(
        scatterGeo,
        new THREE.MeshStandardMaterial({ name: 'world_scatter' }),
        2,
      );
      scatter.userData.ashfoxRole = 'scatter_solid';
      scatter.setMatrixAt(0, new THREE.Matrix4().makeTranslation(8, 1.5, 8));
      scatter.setMatrixAt(1, new THREE.Matrix4().makeTranslation(20, 1.5, 20));
      g.add(scatter);
    }
    return g;
  };

  const assetsManifest = gameWireFixture([
    {
      id: 'hero',
      kind: 'model',
      model: 'hero.glb',
      crowd: {
        texture: 'hero.bat',
        meta: 'hero.bat.json',
        boneCount: 1,
        schemaVersion: 2,
        texelsPerBone: 3,
        width: 3,
        height: 1,
        fps: 10,
        format: 'rgba16f',
        clips: {
          idle: {
            id: 0,
            startRow: 0,
            frameCount: 1,
            durationSeconds: 1,
            loop: 'loop',
          },
        },
      },
    },
    { id: 'cuirass', kind: 'model', model: 'cuirass.glb' },
  ]) as unknown as AshfoxManifest;

  const split = new THREE.Mesh(actorTplGeo, [
    actorTplMat,
    new THREE.MeshStandardMaterial({ alphaTest: 0.5 }),
  ]);
  const runtime = createAshfoxRuntime({
    scene,
    manifest: assetsManifest,
    loader: {
      loadAsync: async (url: string) => {
        if (url.includes('hero'))
          return {
            scene: mkActorScene(actorTplGeo, actorTplMat, true).add(split),
            animations: [],
          };
        if (url.includes('cuirass'))
          return {
            scene: mkActorScene(armorTplGeo, armorTplMat, false),
            animations: [],
          };
        if (url.includes('c_0_0')) return { scene: mkWaterChunk(false), animations: [] };
        if (url.includes('c_1_1')) return { scene: mkWaterChunk(true), animations: [] };
        const hz = new THREE.Group();
        const hzGeo = new THREE.BoxGeometry(2, 1, 2);
        hzGeo.translate(4, 0, 4);
        hz.add(new THREE.Mesh(hzGeo, new THREE.MeshStandardMaterial()));
        return { scene: hz, animations: [] };
      },
    } as never,
  });

  const worldManifest = mkWorldManifest([
    {
      cx: 0,
      cz: 0,
      boundsMin: [-32, 0, -32],
      boundsMax: [0, 24, 0],
      heightMin: 0,
      heightMax: 24,
    },
    {
      cx: 1,
      cz: 1,
      boundsMin: [0, 0, 0],
      boundsMax: [32, 24, 32],
      heightMin: 0,
      heightMax: 24,
      boxColliders: [{ min: [4, 4, 4], max: [12, 5, 12], kind: 'structure' }],
    },
  ]);

  const world = await runtime.loadWorld('wet_life_test', {
    manifest: worldManifest,
    streamSidecars: false,
  });
  await checkCrowdWetTicks(runtime, world, scene);
  const c00 = (await world.loadChunk(0, 0))!;
  const c11 = (await world.loadChunk(1, 1))!;
  world.attachAtmosphere();

  // Finding 5: Mixed water presence per mesh + chunk unload/reload.
  const w00Mat = (c00.root.children[0] as THREE.Mesh).material as THREE.ShaderMaterial;
  const w11Mat = (c11.root.children[0] as THREE.Mesh).material as THREE.ShaderMaterial;
  assert.equal(
    w00Mat.uniforms.uHasSkyExposure!.value,
    0,
    'attribute-absent water keeps vSkyAccess fallback',
  );
  assert.equal(
    w11Mat.uniforms.uHasSkyExposure!.value,
    1,
    'attribute-present water reads _sky_edge.y',
  );
  assert.equal(
    w00Mat.uniforms.uRainIntensity,
    w11Mat.uniforms.uRainIntensity,
    'water variants share live rain uniform',
  );
  const caveMat = (c11.root.children[1] as THREE.Mesh).material as THREE.ShaderMaterial;
  assert.equal(caveMat.uniforms.uHasSkyAccess!.value, 1);
  assert.equal(caveMat.uniforms.uHasSkyExposure!.value, 1);
  assert.equal(w11Mat.uniforms.uHasSkyAccess!.value, 1);
  assert.equal(w00Mat.uniforms.uHasSkyAccess!.value, 0);
  assert.equal(w00Mat.uniforms.uRainIntensity, caveMat.uniforms.uRainIntensity);
  const scatter = c11.root.children[4] as THREE.InstancedMesh;
  const scatterAttr = scatter.geometry.getAttribute('aAshfoxWetExposure');
  assert.deepEqual(
    [scatterAttr.getX(0), scatterAttr.getX(1)],
    [0, 1],
    'streamed scatter roof masks',
  );
  let scatterDisposed = 0;
  scatter.geometry.addEventListener('dispose', () => scatterDisposed++);
  const terrainVariant = (c11.root.children[3] as THREE.Mesh).material as THREE.Material;
  let variantDisposed = 0;
  terrainVariant.addEventListener('dispose', () => variantDisposed++);
  world.unloadChunk(1, 1);
  assert.equal(variantDisposed, 1, 'streamed-before-attach terrain variant released on unload');
  assert.equal(scatterDisposed, 1, 'streamed scatter GPU buffer is disposed on unload');
  assert.equal(
    ((c00.root.children[0] as THREE.Mesh).material as THREE.ShaderMaterial).uniforms
      .uHasSkyExposure!.value,
    0,
  );
  const c11b = (await world.loadChunk(1, 1))!;
  assert.notEqual((c11b.root.children[3] as THREE.Mesh).material, terrainVariant);
  const newScatter = c11b.root.children[4] as THREE.InstancedMesh;
  assert.notEqual(newScatter.geometry, scatter.geometry);
  const rebuilt = newScatter.geometry.getAttribute('aAshfoxWetExposure');
  assert.deepEqual(
    [rebuilt.getX(0), rebuilt.getX(1)],
    [scatterAttr.getX(0), scatterAttr.getX(1)],
    'reload samples identical roof masks',
  );
  assert.equal(
    ((c11b.root.children[0] as THREE.Mesh).material as THREE.ShaderMaterial).uniforms
      .uHasSkyExposure!.value,
    1,
  );
  assert.equal(
    ((c00.root.children[0] as THREE.Mesh).material as THREE.ShaderMaterial).uniforms
      .uHasSkyExposure!.value,
    0,
  );

  // Finding 3: Two independently moving actors + equipped armor from shared templates + BAT crowd.
  const actorA = await runtime.spawn('hero', { world, position: [8, 0.2, 8] });
  const actorB = await runtime.spawn('hero', {
    world,
    position: [20, 0.2, 20],
  });
  const armorA = (await actorA.equip('chest', 'cuirass'))!;
  const armorB = (await actorB.equip('chest', 'cuirass'))!;
  const parent = new THREE.Group();
  parent.position.set(8, 0.2, 8);
  scene.add(parent);
  const crowd = await runtime.createCrowd('hero', 2, {
    world,
    parent,
    batBuffer: new Uint16Array(12),
  });
  crowd.setTransform(0, [0, 0, 0]);
  crowd.setTransform(1, [12, 0, 12]);
  const otherWorld = await runtime.loadWorld('other', {
    manifest: {
      ...worldManifest,
      id: 'other',
      chunks: worldManifest.chunks.map((c) => ({ ...c, boxColliders: [] })),
    },
    streamSidecars: false,
  });
  await otherWorld.loadChunk(1, 1);
  assert.throws(() => otherWorld.bindDynamicEntity(actorA.root), /already has an owning world/);
  const actorC = await runtime.spawn('hero', {
    world: otherWorld,
    position: [8, 0.2, 8],
  });

  world.setWeather('rain');
  otherWorld.attachAtmosphere();
  otherWorld.setWetness({ surfaceWetness: 0.2 });
  world.update(20);
  runtime.update(0.1);

  const matA = (actorA.root.children[0] as THREE.Mesh).material as THREE.MeshStandardMaterial;
  const matB = (actorB.root.children[0] as THREE.Mesh).material as THREE.MeshStandardMaterial;
  const eqMatA = (armorA.root.children[0] as THREE.Mesh).material as THREE.MeshStandardMaterial;
  const eqMatB = (armorB.root.children[0] as THREE.Mesh).material as THREE.MeshStandardMaterial;
  assert.notEqual(matA, actorTplMat, 'actor A clones off shared template material');
  assert.notEqual(matA, matB, 'actor A and B own isolated material refs');
  assert.equal(actorTplGeo.getAttribute('_sky_edge'), undefined, 'shared actor geometry untouched');
  assert.equal(armorTplGeo.getAttribute('_sky_edge'), undefined, 'shared armor geometry untouched');
  assert.equal(
    matA.customProgramCacheKey(),
    matB.customProgramCacheKey(),
    'same program cache key (0 recompiles)',
  );
  assert.equal(
    eqMatA.customProgramCacheKey(),
    eqMatB.customProgramCacheKey(),
    'armor shares program cache key',
  );

  const sC = compileMat(
    (actorC.root.children[0] as THREE.Mesh).material as THREE.MeshStandardMaterial,
  );
  assert.equal(
    sC.uniforms.uAshfoxEntitySkyExposure!.value,
    1,
    'other world independently open at same position',
  );
  assert.equal(sC.uniforms.uAshfoxSurfaceWetness!.value, 0.2);
  const sA = compileMat(matA);
  const sB = compileMat(matB);
  const sEqA = compileMat(eqMatA);
  const sEqB = compileMat(eqMatB);
  assert.equal(sA.uniforms.uAshfoxEntitySkyExposure!.value, 0, 'indoor actor A stays dry');
  assert.equal(sEqA.uniforms.uAshfoxEntitySkyExposure!.value, 0, 'indoor actor A armor stays dry');
  assert.equal(sB.uniforms.uAshfoxEntitySkyExposure!.value, 1, 'outdoor actor B wets');
  assert.equal(sEqB.uniforms.uAshfoxEntitySkyExposure!.value, 1, 'outdoor actor B armor wets');

  const crowdExp = crowd.meshes[0]!.geometry.getAttribute(
    'aAshfoxWetExposure',
  ) as THREE.InstancedBufferAttribute;
  assert.equal(crowdExp.getX(0), 0, 'indoor BAT crowd instance stays dry');
  assert.equal(crowdExp.getX(1), 1, 'outdoor BAT crowd instance wets');

  const [verA, verEqA] = [matA.version, eqMatA.version];
  actorA.root.position.set(22, 0.2, 22);
  actorB.root.position.set(8, 0.2, 8);
  runtime.update(0.1);
  assert.equal(sA.uniforms.uAshfoxEntitySkyExposure!.value, 1, 'moved outdoor actor A now wets');
  assert.equal(
    sEqA.uniforms.uAshfoxEntitySkyExposure!.value,
    1,
    'moved outdoor actor A armor now wets',
  );
  assert.equal(sB.uniforms.uAshfoxEntitySkyExposure!.value, 0, 'moved indoor actor B now dries');
  assert.equal(
    sEqB.uniforms.uAshfoxEntitySkyExposure!.value,
    0,
    'moved indoor actor B armor now dries',
  );
  assert.equal(matA.version, verA, 'zero material version bump / zero recompile');
  assert.equal(eqMatA.version, verEqA, 'zero armor material version bump / zero recompile');

  let matADisposed = 0;
  matA.addEventListener('dispose', () => {
    matADisposed += 1;
  });
  actorA.dispose();
  assert.equal(
    matADisposed,
    1,
    'actor disposal releases & disposes its owned wet material variant',
  );

  otherWorld.dispose();
  assert.equal(actorC.lifecycleState, 'disposed', 'owning world retires its actors');
  assert.notEqual(actorB.lifecycleState, 'disposed', 'other world stays alive');
  world.dispose();
  runtime.dispose();
};

const pending = testRuntimeWetLifecycle().then(() =>
  console.log(
    'sdkwetlife: dynamic actor+armor+crowd isolation, per-mesh water & variant lifecycle ok',
  ),
);
(
  globalThis as typeof globalThis & {
    __ashfoxEngineTestPromises?: Promise<unknown>[];
  }
).__ashfoxEngineTestPromises?.push(pending);

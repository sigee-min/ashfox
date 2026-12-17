import { registerTest } from '../support/pending';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  bindWorldRootPom,
  buildWaterElevationGrid,
  createAshfoxRuntime,
  createAshfoxUnderwaterController,
  createAshfoxWorldAtmosphere,
  deduplicateWorldMaterials,
  injectAshfoxTerrainArrayShader,
  mountAshfoxWorldWater as mountWorldWater,
  resolveAshfoxTerrainArray,
  resolveCameraWaterSample,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { WORLD_WIRE_FIXTURE } from './worldwirefix';

const runGridTests = (): void => {
  const mkW = (name: string, y: number) => {
    const m = new THREE.Mesh(
      new THREE.PlaneGeometry(40, 40).rotateX(-Math.PI / 2),
      new THREE.MeshStandardMaterial({ name: 'world_water' }),
    );
    m.name = name;
    m.position.y = y;
    return m;
  };
  const [lod0Water, lod1Water] = [mkW('c_0_0_LOD0_water', 4), mkW('c_0_0_LOD1_water', 99)];
  const { grid: lodGrid } = buildWaterElevationGrid([lod0Water, lod1Water]);
  const lodSample = resolveCameraWaterSample(lodGrid, new THREE.Vector3(0, 8, 10), 0);
  assert.equal(lodSample.waterY, 4, 'O(1) grid stamps LOD0 water bounds and skips _LOD1/_LOD2');
  const verts = [-20, 2, -20, -12, 2, -20, -12, 2, -12, 12, 12, 12, 20, 12, 12, 20, 12, 20];
  const poolGeo = new THREE.BufferGeometry().setAttribute(
    'position',
    new THREE.Float32BufferAttribute(verts, 3),
  );
  const splitMat = new THREE.MeshStandardMaterial({ name: 'world_water' });
  const { grid: triGrid } = buildWaterElevationGrid([new THREE.Mesh(poolGeo, splitMat)]);
  const gx = Math.floor(-triGrid.minX / triGrid.cellSize);
  const gz = Math.floor(-triGrid.minZ / triGrid.cellSize);
  assert.equal(triGrid.wetMask[gz * triGrid.cols + gx], 0, 'dry gap stays unwatered');
  // Dry interior cave below seaLevel stays dry; outer ocean submerges; controller caches & invalidates; shore texture reuses/disposes.
  const bounds = { minX: -32, minZ: -32, maxX: 32, maxZ: 32 };
  const skirtMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(2400, 2400).rotateX(-Math.PI / 2),
    splitMat,
  );
  skirtMesh.position.y = 10;
  const pondMesh = mkW('pond_LOD0', 2);
  pondMesh.position.set(-16, 2, -16);
  const { grid: caveGrid } = buildWaterElevationGrid([pondMesh, skirtMesh], bounds);
  assert.equal(
    resolveCameraWaterSample(caveGrid, new THREE.Vector3(20, 4, 20), 10).submerged,
    false,
  );
  const outerOcean = resolveCameraWaterSample(caveGrid, new THREE.Vector3(200, 4, 200), 10);
  assert.ok(outerOcean.submerged && Math.abs(outerOcean.uwY - 10) < 1e-6);
  const uwCtrl = createAshfoxUnderwaterController(undefined, bounds);
  const meshSet = new Set([pondMesh, skirtMesh]);
  assert.equal(uwCtrl.refreshMeshes(meshSet, 10), true);
  assert.equal(uwCtrl.refreshMeshes(meshSet, 10), false);
  pondMesh.position.set(16, 3, 16);
  assert.equal(uwCtrl.refreshMeshes(meshSet, 10), true);
  assert.equal(
    resolveCameraWaterSample(uwCtrl.getWaterGrid(), new THREE.Vector3(16, 2, 16), 10).submerged,
    true,
  );
  meshSet.delete(pondMesh);
  assert.equal(uwCtrl.refreshMeshes(meshSet, 10), true);
  assert.equal(
    resolveCameraWaterSample(uwCtrl.getWaterGrid(), new THREE.Vector3(16, 2, 16), 10).submerged,
    false,
  );
  const atmoScene = new THREE.Scene();
  uwCtrl.dispose(atmoScene);
  const atmo = createAshfoxWorldAtmosphere(atmoScene);
  atmo.setShoreGrid(caveGrid);
  const shoreTex1 = atmo.getWetnessUniforms().uAshfoxShoreMap.value;
  let disposedCount = 0;
  shoreTex1.addEventListener('dispose', () => {
    disposedCount += 1;
  });
  atmo.setShoreGrid(caveGrid);
  assert.equal(atmo.getWetnessUniforms().uAshfoxShoreMap.value, shoreTex1);
  assert.equal(disposedCount, 0);
  atmo.setShoreGrid(null);
  assert.equal(disposedCount, 1);
  atmo.dispose();
  skirtMesh.geometry.dispose();
  pondMesh.geometry.dispose();
  (pondMesh.material as THREE.Material).dispose();
  poolGeo.dispose();
  splitMat.dispose();
  [lod0Water, lod1Water].forEach((w) => {
    w.geometry.dispose();
    (w.material as THREE.Material).dispose();
  });
};

const runMultiChunkDedupTest = async (): Promise<void> => {
  const manifest = {
    ...WORLD_WIRE_FIXTURE,
    id: 'mc',
    size: 128,
    chunkSize: 64,
    chunksPerAxis: 2,
    chunks: [
      { cx: 0, cz: 0 },
      { cx: 1, cz: 0 },
      { cx: 0, cz: 1 },
      { cx: 1, cz: 1 },
    ],
  };
  const disposedTexs: THREE.Texture[] = [];
  const disposedMats: THREE.Material[] = [];
  const closedBitmaps: THREE.Texture[] = [];
  const mkAtlas = (fill = 180) => {
    const tex = new THREE.DataTexture(
      new Uint8Array(32 * 16 * 4).fill(fill),
      32,
      16,
      THREE.RGBAFormat,
    );
    tex.needsUpdate = true;
    (tex.image as { close?: () => void }).close = () => closedBitmaps.push(tex);
    const orig = tex.dispose.bind(tex);
    tex.dispose = () => {
      disposedTexs.push(tex);
      orig();
    };
    return tex;
  };
  const trackDispose = <T extends THREE.Material>(m: T): T => {
    const orig = m.dispose.bind(m);
    m.dispose = () => {
      disposedMats.push(m);
      orig();
    };
    return m;
  };
  const TERRAIN_ARR_2X1 = {
    cols: 2,
    rows: 1,
    tilePx: 16,
    pomDepthM: [0.03, 0.03],
    layerCount: 2,
    orientableLayers: [],
    lipLayers: [],
  };
  const scene = new THREE.Scene();
  const runtime = createAshfoxRuntime({
    scene,
    fetchFn: async (url) =>
      String(url).endsWith('.world.json')
        ? new Response(JSON.stringify(manifest), { status: 200 })
        : new Response(null, { status: 404 }),
    loader: {
      loadAsync: async () => {
        const g = new THREE.Group();
        const tMat = trackDispose(
          new THREE.MeshStandardMaterial({
            name: 'world_terrain',
            map: mkAtlas(),
            roughnessMap: mkAtlas(),
            normalMap: mkAtlas(),
          }),
        );
        tMat.userData.ashfoxTerrainArray = TERRAIN_ARR_2X1;
        const lMat = trackDispose(
          new THREE.MeshStandardMaterial({
            name: 'world_leaf_block',
            alphaTest: 0.5,
          }),
        );
        g.add(
          Object.assign(new THREE.Mesh(new THREE.PlaneGeometry(4, 4), tMat), {
            name: 'chunk_terrain',
          }),
        );
        g.add(
          Object.assign(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), lMat), {
            name: 'oak_tree_LOD0',
          }),
        );
        return { scene: g, animations: [] } as never;
      },
    },
  });
  try {
    const world = await runtime.loadWorld('https://cdn.example/worlds/p/mc.world.json', {
      streamSidecars: false,
      enableAtmosphere: false,
    });
    await Promise.all(world.manifest.chunks.map((c) => world.loadChunk(c.cx, c.cz)));
    const cache = (
      world.root.userData as {
        __ashfoxArrCache?: Map<string, THREE.DataArrayTexture>;
      }
    ).__ashfoxArrCache;
    assert.equal(cache?.size, 3, 'allocates 1 DataArrayTexture bundle (base/ormh/normal)');
    const [tMats, lMats] = [new Set<unknown>(), new Set<unknown>()];
    world.root.traverse((o) => {
      if (o.name === 'chunk_terrain') tMats.add((o as THREE.Mesh).material);
      if (o.name === 'oak_tree_LOD0') lMats.add((o as THREE.Mesh).material);
    });
    assert.equal(tMats.size, 1, '4 chunks share 1 canonical world_terrain material');
    assert.equal(lMats.size, 1, '4 chunks share 1 canonical world_leaf_block material');
    const structRoot = new THREE.Group();
    const [texA, texB] = [mkAtlas(180), mkAtlas(90)];
    const [sMatA, sMatB, sMatC, sMatD] = [
      new THREE.MeshStandardMaterial({ name: 'cm_0_0', map: texA }),
      new THREE.MeshStandardMaterial({ name: 'cm_0_0', map: texB }),
      new THREE.MeshStandardMaterial({
        name: 'cm_0_0',
        color: 0xff0000,
        roughness: 0.2,
      }),
      new THREE.MeshStandardMaterial({
        name: 'cm_0_0',
        color: 0x00ff00,
        roughness: 0.9,
      }),
    ].map(trackDispose);
    const [g1, g2] = [new THREE.Group(), new THREE.Group()];
    g1.add(
      new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), sMatA),
      new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), sMatC),
    );
    g2.add(
      new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), sMatB),
      new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), sMatD),
    );
    deduplicateWorldMaterials(g1, structRoot);
    deduplicateWorldMaterials(g2, structRoot);
    assert.notEqual(
      (g1.children[0] as THREE.Mesh).material,
      (g2.children[0] as THREE.Mesh).material,
    );
    assert.notEqual(
      (g1.children[1] as THREE.Mesh).material,
      (g2.children[1] as THREE.Mesh).material,
    );
    assert.equal(disposedTexs.includes(texA) || disposedTexs.includes(texB), false);
    assert.equal(disposedMats.length, 7, 'disposed 4 terrain replacements and 3 leaf duplicates');
    assert.equal(disposedTexs.length, 9, '9 duplicate chunk atlas textures disposed');
    assert.equal(closedBitmaps.length, 9, '9 duplicate atlas ImageBitmaps closed');
    const [uvA, uvB] = [0.25, 0.75].map((offX) => {
      const m = new THREE.MeshStandardMaterial({
        name: 'world_terrain',
        map: mkAtlas(),
      });
      m.map!.offset.set(offX, 0);
      m.map!.repeat.set(0.5, 0.5);
      m.userData.ashfoxTerrainArray = TERRAIN_ARR_2X1;
      return m;
    });
    const [u0, u1] = ['c_0_0', 'c_1_0'].map((n, i) =>
      Object.assign(new THREE.Group(), { name: n }).add(
        new THREE.Mesh(new THREE.PlaneGeometry(2, 2), i === 0 ? uvA : uvB),
      ),
    );
    [u0!, u1!].forEach((u) => {
      bindWorldRootPom(u, world.root);
      deduplicateWorldMaterials(u, world.root);
    });
    const m0 = (u0!.children[0] as THREE.Mesh).material as THREE.MeshStandardMaterial;
    const m1 = (u1!.children[0] as THREE.Mesh).material as THREE.MeshStandardMaterial;
    assert.notEqual(m0, m1, 'terrainArray mats with different UV transforms stay distinct');
    assert.equal(m0.map?.offset.x, 0.25);
    assert.equal(m1.map?.offset.x, 0.75);
  } finally {
    runtime.dispose();
  }
};

const runAtmoAttachAndHorizonTest = (): void => {
  const root = new THREE.Group();
  const terrainMat = new THREE.MeshStandardMaterial({ name: 'world_terrain' });
  const hzMat = new THREE.MeshStandardMaterial({ name: 'world_horizon' });
  const terrainMesh = Object.assign(new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), terrainMat), {
    name: 'c_0_0_lod0',
  });
  const hzMesh = Object.assign(new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), hzMat), {
    name: 'world_horizon_mesh',
  });
  root.add(terrainMesh, hzMesh);
  const scene = new THREE.Scene();
  scene.add(root);
  const cam = new THREE.PerspectiveCamera(45, 1, 0.25, 1000);
  const atmo = createAshfoxWorldAtmosphere(scene);
  atmo.attach(root, cam);
  atmo.setEnabled(true);
  const boundMat = terrainMesh.material as THREE.Material;
  const keyAfterAttach = boundMat.customProgramCacheKey();
  assert.ok(/\|csm\|(?:sky|nosky)\|aerial$/.test(keyAfterAttach), 'binds |csm|*|aerial');
  atmo.update(cam, 0.016);
  assert.equal((terrainMesh.material as THREE.Material).customProgramCacheKey(), keyAfterAttach);
  assert.equal(hzMesh.castShadow, false, 'world_horizon must never cast shadows');
  atmo.dispose();
  [terrainMesh.geometry, hzMesh.geometry, boundMat, terrainMat, hzMat].forEach((d) => d.dispose());
};

const runOrientMaskTest = (): void => {
  const root = new THREE.Group();
  const arrMat = new THREE.MeshStandardMaterial({
    name: 'world_terrain',
    map: new THREE.DataTexture(new Uint8Array(16 * 16 * 4).fill(180), 16, 16),
  });
  const arrMeta = {
    cols: 1,
    rows: 1,
    tilePx: 16,
    pomDepthM: [0.03],
    layerCount: 1,
  };
  const bundle = resolveAshfoxTerrainArray(
    Object.assign(arrMat, { userData: { ashfoxTerrainArray: arrMeta } }),
    root,
  )!;
  const fakeShader = {
    uniforms: {} as Record<string, { value: unknown }>,
    vertexShader: THREE.ShaderLib.standard.vertexShader,
    fragmentShader: THREE.ShaderLib.standard.fragmentShader,
  };
  injectAshfoxTerrainArrayShader(
    fakeShader as unknown as THREE.WebGLProgramParametersWithUniforms,
    bundle,
  );
  assert.ok(Array.isArray(fakeShader.uniforms.uAshfoxSurfaceLayers?.value));
  assert.ok(Array.isArray(fakeShader.uniforms.uAshfoxSurfaceClasses?.value));
  assert.equal(fakeShader.uniforms.uAshfoxPomFadeStart?.value, 5);
  assert.equal(fakeShader.uniforms.uAshfoxPomFadeEnd?.value, 10);
  [arrMat.map, arrMat, bundle.base].forEach((d) => d?.dispose());
};

const runForwardLookAndUnderwaterTest = (): void => {
  const scene = new THREE.Scene();
  const root = new THREE.Group();
  root.userData.worldMeta = {
    size: 128,
    seaLevel: 0,
    atmosphere: {
      exposureEv: 0.6,
      grade: {
        coolRgb: [108, 128, 192],
        warmRgb: [255, 184, 112],
        saturation: 0.92,
        contrast: 1.08,
      },
      clouds: { altitude: 220, coverage: 0.3 },
    },
    worldState: {
      defaultStage: 'night',
      timeStages: [
        { stage: 'night', skyColor: '#12182b', horizonColor: '#243052', fogColor: '#1d2642' },
      ],
    },
  };
  const waterMesh: THREE.Mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(40, 40).rotateX(-Math.PI / 2),
    new THREE.MeshStandardMaterial({ name: 'world_water' }),
  );
  waterMesh.name = 'c_0_0_water';
  root.add(waterMesh);
  scene.add(root);

  const cam = new THREE.PerspectiveCamera(46, 1, 0.25, 1000);
  cam.position.set(0, 6, 0);
  const atmo = createAshfoxWorldAtmosphere(scene);
  atmo.attach(root, cam);
  atmo.setEnabled(true);

  const aerial = (scene.userData as { __ashfoxAerial?: Record<string, { value: unknown }> })
    .__ashfoxAerial;
  assert.ok(aerial, 'worldAtmo publishes __ashfoxAerial when enabled');
  const sky = scene.getObjectByName('ashfoxWorldSky') as THREE.Mesh | undefined;
  const skyMat = sky?.material as THREE.ShaderMaterial | undefined;
  const gradeCool = skyMat?.uniforms.uGradeCool?.value as THREE.Vector3 | undefined;
  assert.ok(gradeCool && gradeCool.z > gradeCool.x, 'cool grade tint preserves blue sky channel');
  const fog = scene.fog as THREE.FogExp2 | null;
  assert.ok(fog && fog.color.b > fog.color.r, 'cool grade tint preserves blue fog channel');

  const noonStage = {
    stage: 'noon',
    sunElevationDeg: 52,
    sunAzimuthDeg: 137,
    skyColor: '#4880ca',
    horizonColor: '#cfe4f7',
    fogColor: '#cfe4f7',
    fogDensity: 0.0012,
    ambientRgb: [0.88, 0.91, 0.96] as const,
  };
  atmo.setStage(noonStage, { weatherMultiplier: 1 });
  const clearDensity = aerial.uAerialFogDensity?.value as number;
  assert.equal(skyMat?.uniforms.uRainHaze?.value, 0, 'clear weather keeps uRainHaze at 0');
  atmo.setStage(noonStage, { weatherMultiplier: 1.6 });
  const rainDensity = aerial.uAerialFogDensity?.value as number;
  assert.ok(
    rainDensity > clearDensity * 1.6,
    'rain weatherMultiplier boosts forward aerial fog density for rain haze',
  );
  assert.ok(
    (skyMat?.uniforms.uRainHaze?.value as number) > 0.5,
    'rain weatherMultiplier drives whitish sky rain haze uniform',
  );
  atmo.setStage(
    {
      stage: 'night',
      sunElevationDeg: 13,
      sunAzimuthDeg: 242,
      skyColor: '#12182b',
      horizonColor: '#243052',
      fogColor: '#1d2642',
      fogDensity: 0.0028,
      ambientRgb: [0.24, 0.3, 0.46] as const,
    },
    { weatherMultiplier: 1 },
  );

  const mounted = mountWorldWater(root);
  cam.position.set(0, -2, 0);
  mounted.prepareCamera(scene, cam);
  assert.ok((aerial.uAshfoxUnderwater?.value as number) > 0.9, 'submerged camera sets aerial uw');
  assert.ok((aerial.uAshfoxUnderwaterDensity?.value as number) > 0, 'submerged sets uw density');
  cam.position.set(0, 4, 0);
  mounted.prepareCamera(scene, cam);
  assert.equal(aerial.uAshfoxUnderwater?.value, 0, 'resurfaced camera clears aerial underwater');
  const waterMat = waterMesh.material as THREE.ShaderMaterial;
  assert.match(waterMat.fragmentShader, /minTransmit/, 'forward water applies RGB Beer-Lambert');

  mounted.dispose();
  atmo.dispose();
  assert.equal((scene.userData as { __ashfoxAerial?: unknown }).__ashfoxAerial, undefined);
  waterMesh.geometry.dispose();
};

[
  runGridTests,
  runAtmoAttachAndHorizonTest,
  runOrientMaskTest,
  runForwardLookAndUnderwaterTest,
].forEach((fn) => fn());
registerTest(runMultiChunkDedupTest());

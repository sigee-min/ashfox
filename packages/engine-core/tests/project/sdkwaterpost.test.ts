import { registerTest } from '../support/pending';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as THREE from 'three';
import { ASHFOX_WATER_COMPOSITE_LAYER } from '../../src/exports/worldSdk';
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
import { runBrowserModule } from '../support/chromeHarness';
import { WORLD_WIRE_FIXTURE } from './worldwirefix';

const BROWSER_WATER_POST = `
import * as THREE from 'three';
import { ASHFOX_WATER_COMPOSITE_LAYER } from '../../src/exports/worldSdk';
import {
  createAshfoxWorldPost as createWorldPost,
  mountAshfoxWorldWater as mountWorldWater,
} from '../../../../packages/library/sdk/three/adapters/v185';

function centerRgb(renderer: THREE.WebGLRenderer): [number, number, number] {
  const gl = renderer.getContext();
  const px = new Uint8Array(4);
  gl.readPixels(32, 32, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
  return [px[0]!, px[1]!, px[2]!];
}

export async function run() {
  const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
  renderer.setSize(64, 64);
  renderer.debug.checkShaderErrors = true;
  renderer.debug.onShaderError = (gl, p, v, f) => {
    throw new Error((gl.getProgramInfoLog(p) || '') + '\\n' + (gl.getShaderInfoLog(v) || '') + '\\n' + (gl.getShaderInfoLog(f) || ''));
  };
  const gl = renderer.getContext();

  const postScene = new THREE.Scene();
  const postTerrain = new THREE.Mesh(
    new THREE.BoxGeometry(8, 1, 8),
    new THREE.MeshBasicMaterial({ name: 'terrain_lod0', color: 0x208040 }),
  );
  postTerrain.name = 'c_0_0_lod0';
  postTerrain.position.set(0, -1, 0);
  const postWater = new THREE.Mesh(
    new THREE.PlaneGeometry(8, 8).rotateX(-Math.PI / 2),
    new THREE.MeshStandardMaterial({ name: 'world_water' }),
  );
  postWater.name = 'c_0_0_lod0_water';
  const postFlora = new THREE.Mesh(
    new THREE.PlaneGeometry(2, 2),
    new THREE.MeshStandardMaterial({ name: 'world_flora_mask' }),
  );
  postFlora.name = 'c_0_0_lod0_flora';
  postTerrain.add(postWater, postFlora);
  postScene.add(postTerrain);

  const mountedPost = mountWorldWater(postScene);
  const waterMaskAfterMount = postWater.layers.mask;
  const floraMaskAfterMount = postFlora.layers.mask;

  let traversals = 0;
  const origTraverse = postScene.traverse.bind(postScene);
  postScene.traverse = (cb: (obj: THREE.Object3D) => void) => {
    traversals += 1;
    return origTraverse(cb);
  };

  const postCam = new THREE.PerspectiveCamera(46, 1, 0.25, 1000);
  postCam.position.set(0, 4, 8);
  postCam.lookAt(0, 0, 0);
  postCam.updateMatrixWorld(true);
  const maskBefore = postCam.layers.mask;

  const postChain = createWorldPost(renderer, postScene);
  postChain.setEnabled(true);
  const renderedInFrustum = postChain.render(postCam);
  const camMaskRestored = postCam.layers.mask === maskBefore;
  const waterMaskAfterRender = postWater.layers.mask;
  const traversalsAfterInFrustum = traversals;
  const visiblePixel = centerRgb(renderer);

  const waterMat = postWater.material as THREE.ShaderMaterial;
  const enabledState = {
    depthWrite: waterMat.depthWrite,
    blending: waterMat.blending,
    hasSceneDepth: waterMat.uniforms.uHasSceneDepth?.value,
    hasColorMap: waterMat.uniforms.uSceneColorMap?.value !== null,
    hasDepthTex: waterMat.uniforms.uSceneDepthMap?.value instanceof THREE.DepthTexture,
  };

  // Off-frustum camera skips water pass cleanly.
  postCam.position.set(0, 0, -20);
  postCam.lookAt(0, 0, -40);
  postCam.updateMatrixWorld(true);
  const renderedOffFrustum = postChain.render(postCam);

  // Hidden parent suppresses water and terrain at center pixel.
  postCam.position.set(0, 4, 8);
  postCam.lookAt(0, 0, 0);
  postCam.updateMatrixWorld(true);
  postTerrain.visible = false;
  const renderedHiddenParent = postChain.render(postCam);
  const hiddenPixel = centerRgb(renderer);

  // Disabling post restores water material state and clears scene taps.
  postTerrain.visible = true;
  postChain.setEnabled(false);
  const disabledState = {
    depthWrite: waterMat.depthWrite,
    blending: waterMat.blending,
    hasSceneDepth: waterMat.uniforms.uHasSceneDepth?.value,
    colorMapNull: waterMat.uniforms.uSceneColorMap?.value === null,
    depthTexNull: waterMat.uniforms.uSceneDepthMap?.value === null,
  };

  const glErr = gl.getError();
  mountedPost.dispose();
  postChain.dispose();
  postTerrain.geometry.dispose();
  postWater.geometry.dispose();
  postFlora.geometry.dispose();
  (postTerrain.material as THREE.Material).dispose();
  (postFlora.material as THREE.Material).dispose();
  renderer.dispose();

  return {
    expectedWaterMask: (1 << 0) | (1 << ASHFOX_WATER_COMPOSITE_LAYER),
    waterMaskAfterMount,
    floraMaskAfterMount,
    renderedInFrustum,
    camMaskRestored,
    waterMaskAfterRender,
    traversalsAfterInFrustum,
    visiblePixel,
    hiddenPixel,
    enabledState,
    renderedOffFrustum,
    renderedHiddenParent,
    disabledState,
    glErr,
  };
}
`;

const assertSinglePassWorldPost = async (): Promise<void> => {
  const res = await runBrowserModule<{
    expectedWaterMask: number;
    waterMaskAfterMount: number;
    floraMaskAfterMount: number;
    renderedInFrustum: boolean;
    camMaskRestored: boolean;
    waterMaskAfterRender: number;
    traversalsAfterInFrustum: number;
    visiblePixel: [number, number, number];
    hiddenPixel: [number, number, number];
    enabledState: {
      depthWrite: boolean;
      blending: number;
      hasSceneDepth: number;
      hasColorMap: boolean;
      hasDepthTex: boolean;
    };
    renderedOffFrustum: boolean;
    renderedHiddenParent: boolean;
    disabledState: {
      depthWrite: boolean;
      blending: number;
      hasSceneDepth: number;
      colorMapNull: boolean;
      depthTexNull: boolean;
    };
    glErr: number;
  }>(BROWSER_WATER_POST, undefined, path.resolve(__dirname, '../support'));

  assert.equal(res.glErr, 0, 'zero WebGL2 errors during single-pass water post');
  assert.equal(res.waterMaskAfterMount, res.expectedWaterMask);
  assert.equal(res.floraMaskAfterMount, 1);
  assert.equal(res.renderedInFrustum, true);
  assert.equal(res.camMaskRestored, true, 'camera layers mask restored after post.render');
  assert.equal(res.waterMaskAfterRender, res.expectedWaterMask);
  assert.equal(res.traversalsAfterInFrustum, 0, 'zero Ashfox scene.traverse during post.render');
  assert.equal(res.enabledState.depthWrite, true);
  assert.equal(res.enabledState.blending, THREE.NoBlending);
  assert.equal(res.enabledState.hasSceneDepth, 1);
  assert.equal(res.enabledState.hasColorMap, true);
  assert.equal(res.enabledState.hasDepthTex, true);
  assert.equal(res.renderedOffFrustum, true);
  assert.equal(res.renderedHiddenParent, true);
  assert.notDeepEqual(
    res.visiblePixel,
    res.hiddenPixel,
    'visible water+terrain renders distinct pixels from hidden parent',
  );
  assert.equal(res.disabledState.depthWrite, false);
  assert.equal(res.disabledState.blending, THREE.NormalBlending);
  assert.equal(res.disabledState.hasSceneDepth, 0);
  assert.equal(res.disabledState.colorMapNull, true);
  assert.equal(res.disabledState.depthTexNull, true);
};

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
      enablePost: false,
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

[runGridTests, runAtmoAttachAndHorizonTest, runOrientMaskTest].forEach((fn) => fn());
registerTest(
  (async () => {
    await runMultiChunkDedupTest();
    await assertSinglePassWorldPost();
  })(),
);

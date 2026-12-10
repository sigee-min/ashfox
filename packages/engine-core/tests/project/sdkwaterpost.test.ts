import assert from 'node:assert/strict';
import * as THREE from 'three';
import { ASHFOX_REFL_DETAIL_LAYER, ASHFOX_WATER_COMPOSITE_LAYER } from '../../src/exports/worldSdk';
import { createAshfoxWorldPost as createWorldPost } from '../../../../library/sdk/three/v185/worldPost';
import { mountAshfoxWorldWater as mountWorldWater } from '../../../../library/sdk/three/v185/worldWaterMount';
import { loadWorldFromManifestUrl } from '../../../render-core/src/worldLoader';
import {
  buildWaterElevationGrid,
  createAshfoxPlanarWaterController,
  resolveCameraWaterSample,
} from '../../../../library/sdk/three/v185/worldWaterPlanar';
import { createAshfoxWorldAtmosphere } from '../../../../library/sdk/three/v185/worldAtmo';
import * as worldFloraMod from '../../../../library/sdk/three/v185/worldFlora';
import { ASHFOX_POM_ENABLE_UNIFORM } from '../../../../library/sdk/three/v185/worldWaterMath';
import {
  bindWorldRootPom,
  injectAshfoxTerrainArrayShader,
  resolveAshfoxTerrainArray,
} from '../../../../library/sdk/three/v185/worldWaterPom';
import { WORLD_WIRE_FIXTURE } from './worldwirefix';

const createMockBlitGl = (blitCalls: { mask: number; filter: number }[]) => ({
  READ_FRAMEBUFFER_BINDING: 0x8caa,
  DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
  READ_FRAMEBUFFER: 0x8ca8,
  DRAW_FRAMEBUFFER: 0x8ca9,
  COLOR_BUFFER_BIT: 0x4000,
  DEPTH_BUFFER_BIT: 0x0100,
  NEAREST: 0x2600,
  SCISSOR_TEST: 0x0c11,
  RENDERER: 0x1f01,
  getExtension: () => null,
  getParameter: (p: number) => (p === 0x1f01 ? 'Metal' : null),
  isEnabled: () => false,
  disable: () => {},
  enable: () => {},
  bindFramebuffer: () => {},
  blitFramebuffer: (...a: number[]) => blitCalls.push({ mask: a[8]!, filter: a[9]! }),
});

const collectDrawn = (obj: THREE.Object3D, cam: THREE.Camera, out: string[]): void => {
  if (obj.visible === false) return;
  if ((obj as THREE.Mesh).isMesh && obj.layers.test(cam.layers)) out.push(obj.name || 'unnamed');
  for (const child of obj.children) collectDrawn(child, cam, out);
};

export const assertSinglePassWorldPost = (): void => {
  const passCalls: { kind: string; drawn: string[] }[] = [];
  const blitCalls: { mask: number; filter: number }[] = [];
  let activeTarget: unknown = null;
  const fakeFbos = new WeakMap<object, object>();
  const mockGl = createMockBlitGl(blitCalls);
  const postScene = new THREE.Scene();
  const postTerrain = new THREE.Mesh(
    new THREE.BoxGeometry(8, 1, 8),
    new THREE.MeshStandardMaterial({ name: 'terrain_lod0' }),
  );
  postTerrain.name = 'c_0_0_lod0';
  const postWater = new THREE.Mesh(
    new THREE.PlaneGeometry(8, 8),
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
  assert.equal(postWater.layers.mask, (1 << 0) | (1 << ASHFOX_WATER_COMPOSITE_LAYER));
  assert.equal(postFlora.layers.mask, 1 << ASHFOX_REFL_DETAIL_LAYER);
  const plainCam = new THREE.PerspectiveCamera(46, 1, 0.25, 1000);
  const plainDrawn: string[] = [];
  collectDrawn(postScene, plainCam, plainDrawn);
  assert.ok(
    plainDrawn.includes('c_0_0_lod0_water'),
    'default layer-0 camera sees water when postprocessing is disabled',
  );

  let totalTraversalsDuringRender = 0;
  const origTraverse = postScene.traverse.bind(postScene);
  postScene.traverse = (cb: (obj: THREE.Object3D) => void) => {
    totalTraversalsDuringRender += 1;
    return origTraverse(cb);
  };
  const noop = () => {};
  const postRenderer = {
    toneMapping: THREE.NoToneMapping,
    toneMappingExposure: 1,
    outputColorSpace: THREE.SRGBColorSpace,
    autoClear: true,
    capabilities: { isWebGL2: true },
    properties: {
      get: (obj: object) => {
        if (!fakeFbos.has(obj)) fakeFbos.set(obj, { __webglFramebuffer: {} });
        return fakeFbos.get(obj);
      },
    },
    getContext: () => mockGl,
    getPixelRatio: () => 1,
    getSize: (v: THREE.Vector2) => v.set(64, 64),
    getDrawingBufferSize: (v: THREE.Vector2) => v.set(64, 64),
    getRenderTarget: () => activeTarget,
    setRenderTarget: (rt: unknown) => (activeTarget = rt),
    getClearColor: (c: THREE.Color) => c.set(0, 0, 0),
    getClearAlpha: () => 1,
    setClearColor: noop,
    setClearAlpha: noop,
    compile: noop,
    clear: noop,
    clearDepth: () => passCalls.push({ kind: 'clearDepth', drawn: [] }),
    render: (s: THREE.Scene, c: THREE.Camera) => {
      const drawn: string[] = [];
      if (s === postScene) collectDrawn(s, c, drawn);
      else
        for (const ch of s.children)
          drawn.push(`post_tri_${(ch as THREE.Mesh).geometry?.getAttribute('position')?.count}`);
      passCalls.push({ kind: s === postScene ? 'render' : 'uber_post', drawn });
    },
    readRenderTargetPixels: noop,
  } as unknown as THREE.WebGLRenderer;
  const postCam = new THREE.PerspectiveCamera(46, 1, 0.25, 1000);
  postCam.position.set(0, 0, 8);
  postCam.lookAt(0, 0, 0);
  postCam.updateMatrixWorld(true);
  postCam.layers.enable(ASHFOX_REFL_DETAIL_LAYER);
  const maskBefore = postCam.layers.mask;
  const postChain = createWorldPost(postRenderer, postScene);
  postChain.setEnabled(true);
  assert.equal(postChain.render(postCam), true);
  assert.equal(postCam.layers.mask, maskBefore, 'camera layers mask restored after post.render');
  assert.equal(postWater.layers.mask, (1 << 0) | (1 << ASHFOX_WATER_COMPOSITE_LAYER));
  assert.equal(totalTraversalsDuringRender, 0, 'zero Ashfox scene.traverse during post.render');
  assert.equal(
    passCalls.some((p) => p.kind === 'clearDepth'),
    false,
    'no clearDepth hack',
  );
  const opaqueRenders = passCalls.filter(
    (p) => p.kind === 'render' && p.drawn.includes('c_0_0_lod0'),
  );
  assert.equal(opaqueRenders.length, 1, 'opaque world rendered once');
  assert.equal(opaqueRenders[0]!.drawn.includes('c_0_0_lod0_water'), false);
  const waterPassCall = passCalls.find((p) => p.drawn.includes('c_0_0_lod0_water'));
  assert.deepEqual(waterPassCall?.drawn, ['c_0_0_lod0_water']);
  const uberPostCall = passCalls.find((p) => p.kind === 'uber_post');
  assert.ok(uberPostCall?.drawn.includes('post_tri_3'), '1-pass 3-vertex uber composite');
  assert.ok(
    blitCalls.some((b) => b.mask === mockGl.COLOR_BUFFER_BIT) &&
      blitCalls.some((b) => b.mask === mockGl.DEPTH_BUFFER_BIT),
    'WebGL2 blitFramebuffer copies opaque color and depth before water draw',
  );
  // Off-frustum camera: 0 blitFramebuffer calls, 0 waterPass draws
  const blitsBeforeOff = blitCalls.length;
  const passesBeforeOff = passCalls.length;
  postCam.position.set(0, 0, -20);
  postCam.lookAt(0, 0, -40);
  postCam.updateMatrixWorld(true);
  assert.equal(postChain.render(postCam), true);
  assert.equal(blitCalls.length, blitsBeforeOff, 'off-frustum skips blit');
  const offPasses = passCalls.slice(passesBeforeOff);
  assert.equal(offPasses.length, 2, 'off-frustum runs opaque + uber_post only');
  assert.equal(
    offPasses.some((p) => p.drawn.includes('c_0_0_lod0_water')),
    false,
  );
  const waterMeshRef: THREE.Mesh = postWater;
  const waterShaderMat = waterMeshRef.material as THREE.ShaderMaterial;
  assert.equal(waterShaderMat.uniforms.uHasSceneDepth?.value, 1);
  assert.ok(waterShaderMat.uniforms.uSceneColorMap?.value !== null);
  assert.ok(waterShaderMat.uniforms.uSceneDepthMap?.value instanceof THREE.DepthTexture);
  mountedPost.dispose();
  postChain.dispose();
  postTerrain.geometry.dispose();
  postWater.geometry.dispose();
  postFlora.geometry.dispose();
  (postTerrain.material as THREE.Material).dispose();
  (postFlora.material as THREE.Material).dispose();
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
  const lodSample = resolveCameraWaterSample(
    lodGrid,
    new THREE.Vector3(0, 8, 10),
    new THREE.Vector3(0, -0.3, -1).normalize(),
    0,
  );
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
  poolGeo.dispose();
  splitMat.dispose();
  const binChunk = {
    heights: new Float32Array([0, 0, 0, 0]),
    waterTops: new Float32Array([7.5, 7.5, 7.5, 7.5]),
    gridSize: 2,
    size: 16,
  };
  for (const input of [binChunk, new Map([['0_0', binChunk]]), { '0_0': binChunk }]) {
    const s = resolveCameraWaterSample(
      buildWaterElevationGrid([], input).grid,
      new THREE.Vector3(0, 5, 0),
      new THREE.Vector3(0, 0, -1),
      0,
    );
    assert.equal(s.submerged && s.uwY === 7.5, true);
  }
  [lod0Water, lod1Water].forEach((w) => {
    w.geometry.dispose();
    (w.material as THREE.Material).dispose();
  });
};

const runMultiChunkDedupTest = async (): Promise<void> => {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url) =>
    String(url).endsWith('.world.json')
      ? new Response(
          JSON.stringify({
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
          }),
          { status: 200 },
        )
      : new Response(null, { status: 404 });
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
  try {
    const loaded = await loadWorldFromManifestUrl('https://cdn.example/worlds/p/mc.world.json', {
      loadGlb: async () => {
        const g = new THREE.Group();
        const tMat = trackDispose(
          new THREE.MeshStandardMaterial({
            name: 'world_terrain',
            map: mkAtlas(),
            roughnessMap: mkAtlas(),
            normalMap: mkAtlas(),
          }),
        );
        tMat.userData.ashfoxTerrainArray = {
          cols: 2,
          rows: 1,
          tilePx: 16,
          layerCount: 2,
          orientableLayers: [],
          lipLayers: [],
        };
        const lMat = trackDispose(
          new THREE.MeshStandardMaterial({ name: 'world_leaf_block', alphaTest: 0.5 }),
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
        return { scene: g };
      },
    });
    const cache = (
      loaded.scene.userData as { __ashfoxArrCache?: Map<string, THREE.DataArrayTexture> }
    ).__ashfoxArrCache;
    assert.equal(cache?.size, 3, 'allocates 1 DataArrayTexture bundle (base/ormh/normal)');
    const [tMats, lMats] = [new Set<unknown>(), new Set<unknown>()];
    loaded.scene.traverse((o) => {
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
      new THREE.MeshStandardMaterial({ name: 'cm_0_0', color: 0xff0000, roughness: 0.2 }),
      new THREE.MeshStandardMaterial({ name: 'cm_0_0', color: 0x00ff00, roughness: 0.9 }),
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
    worldFloraMod.deduplicateWorldMaterials(g1, structRoot);
    worldFloraMod.deduplicateWorldMaterials(g2, structRoot);
    assert.notEqual(
      (g1.children[0] as THREE.Mesh).material,
      (g2.children[0] as THREE.Mesh).material,
    );
    assert.notEqual(
      (g1.children[1] as THREE.Mesh).material,
      (g2.children[1] as THREE.Mesh).material,
    );
    assert.equal(disposedTexs.includes(texA) || disposedTexs.includes(texB), false);
    assert.equal(disposedMats.length, 6, '6 duplicate chunk materials disposed');
    assert.equal(disposedTexs.length, 9, '9 duplicate chunk atlas textures disposed');
    assert.equal(closedBitmaps.length, 9, '9 duplicate atlas ImageBitmaps closed');
    const [uvA, uvB] = [0.25, 0.75].map((offX) => {
      const m = new THREE.MeshStandardMaterial({ name: 'world_terrain', map: mkAtlas() });
      m.map!.offset.set(offX, 0);
      m.map!.repeat.set(0.5, 0.5);
      m.userData.ashfoxTerrainArray = {
        cols: 2,
        rows: 1,
        tilePx: 16,
        layerCount: 2,
        orientableLayers: [],
        lipLayers: [],
      };
      return m;
    });
    const [u0, u1] = ['c_0_0', 'c_1_0'].map((n, i) =>
      Object.assign(new THREE.Group(), { name: n }).add(
        new THREE.Mesh(new THREE.PlaneGeometry(2, 2), i === 0 ? uvA : uvB),
      ),
    );
    [u0!, u1!].forEach((u) => {
      bindWorldRootPom(u, loaded.scene);
      worldFloraMod.deduplicateWorldMaterials(u, loaded.scene);
    });
    const m0 = (u0!.children[0] as THREE.Mesh).material as THREE.MeshStandardMaterial;
    const m1 = (u1!.children[0] as THREE.Mesh).material as THREE.MeshStandardMaterial;
    assert.notEqual(m0, m1, 'terrainArray mats with different UV transforms stay distinct');
    assert.equal(m0.map?.offset.x, 0.25);
    assert.equal(m1.map?.offset.x, 0.75);
  } finally {
    globalThis.fetch = prevFetch;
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

const runOrientMaskAndReflPomTest = (): void => {
  const root = new THREE.Group();
  const arrMat = new THREE.MeshStandardMaterial({
    name: 'world_terrain',
    map: new THREE.DataTexture(new Uint8Array(16 * 16 * 4).fill(180), 16, 16),
  });
  const arrMeta = {
    cols: 1,
    rows: 1,
    tilePx: 16,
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
  assert.ok(fakeShader.uniforms.uAshfoxMacroScales?.value instanceof THREE.Vector2);
  assert.equal(fakeShader.uniforms.uAshfoxPomFadeStart?.value, 5);
  assert.equal(fakeShader.uniforms.uAshfoxPomFadeEnd?.value, 10);
  let pomDuringRefl = 1;
  const planar = createAshfoxPlanarWaterController();
  const scene = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(45, 1, 0.25, 1000);
  cam.position.set(0, 6, 12);
  cam.lookAt(0, 0, 0);
  const wMat = new THREE.ShaderMaterial({
    uniforms: {
      uPlanarReflMap: { value: null },
      uHasPlanarRefl: { value: 0 },
      uReflMatrix: { value: new THREE.Matrix4() },
      uWaterY: { value: 0 },
    },
  });
  const waterMesh = new THREE.Mesh(new THREE.PlaneGeometry(32, 32).rotateX(-Math.PI / 2), wMat);
  planar.refreshMeshes(new Set([waterMesh]), 0);
  const fakeRenderer = {
    capabilities: { isWebGL2: true },
    xr: { enabled: false },
    shadowMap: { autoUpdate: false },
    getPixelRatio: () => 1,
    getSize: (v: THREE.Vector2) => v.set(64, 64),
    getRenderTarget: () => null,
    setRenderTarget: () => {},
    clear: () => {},
    render: () => {
      pomDuringRefl = ASHFOX_POM_ENABLE_UNIFORM.value;
    },
  } as unknown as THREE.WebGLRenderer;
  planar.renderReflection(fakeRenderer, scene, cam, new Set([wMat]), new Set([waterMesh]));
  assert.equal(pomDuringRefl, 0, 'ASHFOX_POM_ENABLE_UNIFORM gated to 0 during planar reflection');
  assert.equal(ASHFOX_POM_ENABLE_UNIFORM.value, 1, 'ASHFOX_POM_ENABLE_UNIFORM restored after refl');
  planar.dispose(scene);
  [arrMat.map, arrMat, bundle.base, waterMesh.geometry, wMat].forEach((d) => d?.dispose());
};

[
  assertSinglePassWorldPost,
  runGridTests,
  runAtmoAttachAndHorizonTest,
  runOrientMaskAndReflPomTest,
].forEach((fn) => fn());
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
const pending = runMultiChunkDedupTest();
if (Array.isArray(bucket)) bucket.push(pending);
else
  pending.catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });

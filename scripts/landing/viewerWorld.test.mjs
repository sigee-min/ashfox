import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeHeightBinResponse, makeWorldManifestResponse, withMockFetch } from './leaseDom.mjs';

const require = createRequire(import.meta.url);
const { buildSync } = require('esbuild');
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { SDK_TEXT_LOADERS } = require(path.join(repoRoot, 'scripts/shared/sdkLibrary.js'));

const bundleModule = async (tempDir, name, source) => {
  const outfile = path.join(tempDir, `${name}.bundle.mjs`);
  buildSync({
    stdin: { contents: source, resolveDir: repoRoot, loader: 'js' },
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    absWorkingDir: repoRoot,
    loader: SDK_TEXT_LOADERS,
  });
  return import(pathToFileURL(outfile).href);
};

const tempDir = await mkdtemp(path.join(tmpdir(), 'ashfox-viewer-world-test-'));
try {
  const {
    THREE,
    GLTFLoader,
    MeshoptDecoder,
    sharedTexturePlugin,
    createAshfoxRuntime,
    readWorldManifest,
    WORLD_WIRE_FIXTURE,
    fetchGlbBuffer,
    createLodController,
    createWorldPost,
    createWorldAtmosphere,
  } = await bundleModule(
    tempDir,
    'harness',
    `
    import * as THREE from 'three';
    export { THREE };
    export { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
    export { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
    export {
      sharedTexturePlugin,
      createAshfoxRuntime,
    } from ${JSON.stringify(path.join(repoRoot, 'packages/library/sdk/three/adapters/v185/index.ts'))};
    export { fetchGlbBuffer } from ${JSON.stringify(path.join(repoRoot, 'packages/render-core/src/glbBuffers.ts'))};
    export { createLodController } from ${JSON.stringify(path.join(repoRoot, 'packages/render-core/src/lodController.ts'))};
    export { readWorldManifest } from ${JSON.stringify(path.join(repoRoot, 'packages/library/sdk/spec/worldManifest.ts'))};
    export { WORLD_WIRE_FIXTURE } from ${JSON.stringify(path.join(repoRoot, 'packages/engine-core/tests/project/worldwirefix.ts'))};
    export { createAshfoxWorldPost as createWorldPost } from ${JSON.stringify(path.join(repoRoot, 'packages/library/sdk/three/adapters/v185/index.ts'))};
    export { createAshfoxWorldAtmosphere as createWorldAtmosphere } from ${JSON.stringify(path.join(repoRoot, 'packages/library/sdk/three/adapters/v185/index.ts'))};
  `,
  );

  const worldManifestResponse = (id, chunksPerAxis, chunks, extra) =>
    makeWorldManifestResponse(
      readWorldManifest,
      WORLD_WIRE_FIXTURE,
      id,
      chunksPerAxis,
      chunks,
      extra,
    );
  const heightBinResponse = () => makeHeightBinResponse(WORLD_WIRE_FIXTURE);

  const seenFetch = [];
  const seenGlb = [];
  const rtA = createAshfoxRuntime({
    scene: new THREE.Scene(),
    fetchFn: async (url) => {
      seenFetch.push(String(url));
      if (String(url).includes('a.world.json')) {
        return worldManifestResponse('a', 1, [{ cx: 0, cz: 0 }], {
          horizonFile: 'world_horizon.glb',
        });
      }
      return heightBinResponse();
    },
    loader: {
      loadAsync: async (url) => {
        seenGlb.push(url);
        const g = new THREE.Group();
        if (url.includes('world_horizon.glb')) {
          const geom = new THREE.BufferGeometry();
          geom.setAttribute(
            'position',
            new THREE.Float32BufferAttribute(
              [-0.1, 0, -0.1, 0.1, 0, -0.1, 0.1, 0, 0.1, 0.5, 0, 0.5, 1.0, 0, 0.5, 1.0, 0, 1.0],
              3,
            ),
          );
          geom.setIndex([0, 1, 2, 3, 4, 5]);
          const m = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
          m.scale.set(96, 1, 96);
          g.add(m);
        }
        return { scene: g, animations: [] };
      },
    },
  });
  try {
    const worldA = await rtA.loadWorld('https://cdn.example/worlds/a/a.world.json?v=hash999', {
      streamSidecars: true,
      enableAtmosphere: false,
      enablePost: false,
    });
    await worldA.loadChunk(0, 0);
    const hzMesh = worldA.root.getObjectByName('world_horizon')?.children[0];
    assert.ok(
      hzMesh && hzMesh.visible === true && hzMesh.geometry.drawRange.count === 3,
      'quantized scaled horizon keeps exterior tri via bindHorizonTiles drawRange',
    );
    assert.ok(seenGlb.includes('https://cdn.example/worlds/a/world_horizon.glb?v=hash999'));
    assert.ok(seenGlb.includes('https://cdn.example/worlds/a/chunks/c_0_0.glb?v=hash999'));
    assert.ok(seenFetch.includes('https://cdn.example/worlds/a/chunks/c_0_0.height.bin?v=hash999'));
  } finally {
    rtA.dispose();
  }

  globalThis.self ??= globalThis;
  const vDecoded = [];
  const vManager = new THREE.LoadingManager();
  vManager.setURLModifier((u) =>
    /^(blob:|data:)/i.test(u) || u.includes('?') ? u : `${u}?v=hash999`,
  );
  vManager.addHandler(/\.png(\?|$)/, {
    load: (url, onLoad) => {
      vDecoded.push(url);
      onLoad(new THREE.Texture());
    },
  });
  const vLoader = new GLTFLoader(vManager)
    .setMeshoptDecoder(MeshoptDecoder)
    .register(sharedTexturePlugin);
  const texDoc = JSON.stringify({
    asset: { version: '2.0' },
    images: [{ uri: 'textures/terrain_base.png' }],
    textures: [{ source: 0 }],
  });
  await (
    await vLoader.parseAsync(texDoc, 'https://cdn.example/worlds/a/chunks/')
  ).parser.getDependency('texture', 0);
  assert.ok(
    vDecoded.includes('https://cdn.example/worlds/a/chunks/textures/terrain_base.png?v=hash999'),
  );

  // Pillar 3 & flora fade checks in canonical Three SDK worldStream
  {
    const prevRaf = globalThis.requestAnimationFrame;
    const manifestChunks = [];
    for (let cx = 0; cx < 3; cx += 1) {
      for (let cz = 0; cz < 2; cz += 1) manifestChunks.push({ cx, cz });
    }
    const cam = new THREE.PerspectiveCamera(50, 1, 0.1, 500);
    cam.position.set(-64, 10, -64);
    cam.lookAt(128, 0, -64);
    cam.updateMatrixWorld(true);
    let activeLoads = 0;
    let peakLoads = 0;
    const chunkUrls = [];
    const initTextures = new Set();
    const rafCalls = [];
    globalThis.requestAnimationFrame = (cb) => {
      rafCalls.push(1);
      return Number(setTimeout(() => cb(performance.now()), 2));
    };
    const rtStream = createAshfoxRuntime({
      scene: new THREE.Scene(),
      renderer: { initTexture: (t) => initTextures.add(t) },
      camera: cam,
      fetchFn: async (url) => {
        if (String(url).includes('stream.world.json')) {
          return worldManifestResponse('stream', 3, manifestChunks, {
            horizonFile: 'world_horizon.glb',
            canopyFile: 'world_canopy.glb',
          });
        }
        return heightBinResponse();
      },
      loader: {
        loadAsync: async (url) => {
          const g = new THREE.Group();
          if (url.includes('world_horizon.glb') || url.includes('world_canopy.glb')) {
            return { scene: g, animations: [] };
          }
          chunkUrls.push(url);
          activeLoads += 1;
          peakLoads = Math.max(peakLoads, activeLoads);
          await new Promise((r) => setTimeout(r, 5));
          activeLoads -= 1;
          const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
          const floraMat = new THREE.MeshStandardMaterial({ name: 'world_flora_mask', map: tex });
          floraMat.userData.ashfoxFlora = { windSway: true };
          const floraMesh = Object.assign(new THREE.Mesh(new THREE.PlaneGeometry(1, 1), floraMat), {
            name: 'chunk_flora',
          });
          g.add(floraMesh);
          return { scene: g, animations: [] };
        },
      },
    });
    try {
      const world = await rtStream.loadWorld('https://cdn.example/worlds/s/stream.world.json', {
        camera: cam,
        streamSidecars: true,
        enableAtmosphere: false,
        enablePost: false,
      });
      assert.ok(
        world.root.getObjectByName('world_horizon') && world.root.getObjectByName('world_canopy'),
      );
      await world.streamAround(cam, 240);
      assert.ok(peakLoads <= 4, `worldStream concurrency ${peakLoads} exceeded 4`);
      assert.ok(
        rafCalls.length >= 3,
        `6 chunks must commit <= 2 per rAF (got ${rafCalls.length} rAFs)`,
      );
      assert.equal(initTextures.size, 1, 'canonical world_flora_mask texture uploaded once');
      const ahead = chunkUrls.findIndex((u) => u.includes('c_2_0.glb'));
      const behind = chunkUrls.findIndex((u) => u.includes('c_0_1.glb'));
      assert.ok(ahead >= 0 && behind >= 0);
      const floraMesh = world.root.getObjectByName('chunk_flora');
      const shader = {
        uniforms: {},
        vertexShader: '#include <common>\n#include <begin_vertex>',
        fragmentShader:
          '#include <common>\n#include <normal_fragment_begin>\n#include <alphatest_fragment>',
      };
      floraMesh.material.onBeforeCompile(shader, {});
      assert.match(shader.vertexShader, /95\.0/);
      assert.match(shader.vertexShader, /130\.0/);
      assert.match(shader.fragmentShader, /vAshfoxFloraFade/);
    } finally {
      rtStream.dispose();
      globalThis.requestAnimationFrame = prevRaf;
    }
  }

  // Pillar 3: 64MB byte-budget LRU GLB cache (no 6-entry cap, evicts oldest past 64MB)
  {
    const prevFetch3 = globalThis.fetch;
    const halfBudget = 32 * 1024 * 1024;
    let fetches = 0;
    globalThis.fetch = async (url) => {
      fetches += 1;
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        arrayBuffer: async () => new ArrayBuffer(url.endsWith('c.glb') ? 1 : halfBudget),
      };
    };
    try {
      const b1 = await fetchGlbBuffer('https://cache.test/a.glb');
      const b2 = await fetchGlbBuffer('https://cache.test/b.glb');
      const b1Hit = await fetchGlbBuffer('https://cache.test/a.glb');
      assert.equal(b1Hit, b1, 'cache hit must return exact ArrayBuffer without copy');
      assert.equal(fetches, 2);
      await fetchGlbBuffer('https://cache.test/c.glb');
      await fetchGlbBuffer('https://cache.test/a.glb');
      assert.equal(fetches, 3, 'recently touched a.glb must remain cached');
      await fetchGlbBuffer('https://cache.test/b.glb');
      assert.equal(fetches, 4, 'oldest b.glb must have been evicted at 64MB ceiling');
      assert.equal(b2.byteLength, halfBudget);
    } finally {
      globalThis.fetch = prevFetch3;
    }
  }

  // Pillar 3: O(1) incremental LOD stats match ground-truth geometry traversal on every tier switch
  {
    const countVisibleStats = (root) => {
      let triangles = 0;
      let vertices = 0;
      const visit = (obj) => {
        if (!obj.visible) return;
        if (obj.isMesh && obj.geometry?.attributes?.position) {
          const pos = obj.geometry.attributes.position;
          const cnt = obj.isInstancedMesh ? obj.count : 1;
          vertices += pos.count * cnt;
          triangles += obj.geometry.index
            ? Math.round((obj.geometry.index.count / 3) * cnt)
            : Math.round((pos.count / 3) * cnt);
        }
        for (const c of obj.children) visit(c);
      };
      visit(root);
      return { triangles, vertices };
    };
    const worldRoot = new THREE.Group();
    worldRoot.userData.worldMeta = { size: 128 };
    const baseTerrain = new THREE.Mesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshBasicMaterial(),
    );
    worldRoot.add(baseTerrain);
    for (let cx = 0; cx < 2; cx += 1) {
      const chunk = new THREE.Group();
      chunk.name = `c_${cx}_0`;
      chunk.position.set(cx * 64, 0, 0);
      const l0 = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
      l0.name = `c_${cx}_0_LOD0`;
      const l1 = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial());
      l1.name = `c_${cx}_0_LOD1`;
      const l2 = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial());
      l2.name = `c_${cx}_0_LOD2`;
      chunk.add(l0, l1, l2);
      worldRoot.add(chunk);
    }
    const lod = createLodController();
    const bounds = new THREE.Box3().setFromObject(worldRoot);
    lod.attachModel(worldRoot, bounds);
    for (const pos of [
      new THREE.Vector3(0, 5, 0),
      new THREE.Vector3(64, 5, 110),
      new THREE.Vector3(32, 10, 300),
    ]) {
      lod.update(pos);
      const got = lod.getState();
      const expected = countVisibleStats(worldRoot);
      assert.equal(got.triangles, expected.triangles, 'O(1) LOD triangles parity');
      assert.equal(got.vertices, expected.vertices, 'O(1) LOD vertices parity');
    }
    for (const mode of ['LOD0', 'LOD1', 'LOD2', 'auto']) {
      const got = lod.setLod(mode);
      const expected = countVisibleStats(worldRoot);
      assert.equal(got.triangles, expected.triangles, `setLod(${mode}) triangles parity`);
      assert.equal(got.vertices, expected.vertices, `setLod(${mode}) vertices parity`);
    }
    lod.reset();
  }

  // createAshfoxWorldPost saves & restores caller toneMapping / exposure across enable/dispose
  {
    const fakeRenderer = {
      toneMapping: THREE.ReinhardToneMapping,
      toneMappingExposure: 0.9,
      autoClear: true,
      capabilities: { isWebGL2: true, maxSamples: 4 },
      getContext: () => ({
        RENDERER: 0x1f01,
        RENDERBUFFER: 0x8d41,
        RGBA16F: 0x881a,
        DEPTH_COMPONENT24: 0x81a6,
        SAMPLES: 0x80a9,
        getExtension: () => null,
        getParameter: () => 'SwiftShader',
        getInternalformatParameter: (target, format, pname) => {
          assert.equal(target, 0x8d41);
          assert.equal(pname, 0x80a9);
          assert.ok(format === 0x881a || format === 0x81a6);
          return Int32Array.from([4, 2]);
        },
      }),
      getPixelRatio: () => 1,
      getSize: (v) => v.set(320, 200),
      getRenderTarget: () => null,
      setRenderTarget: () => undefined,
      render: () => undefined,
    };
    const post = createWorldPost(fakeRenderer, new THREE.Scene());
    post.setEnabled(true);
    post.render(new THREE.PerspectiveCamera());
    post.setEnabled(false);
    assert.equal(fakeRenderer.toneMapping, THREE.ReinhardToneMapping);
    assert.equal(fakeRenderer.toneMappingExposure, 0.9);
    post.dispose();
    assert.equal(fakeRenderer.toneMapping, THREE.ReinhardToneMapping);
    assert.equal(fakeRenderer.toneMappingExposure, 0.9);
  }

  // Pillar 1 & 2 source invariants: cameraSpawn framing, near=0.25 frustum, zero bindLegacyDomControls, single-pass opaque capture
  {
    const rText = (p) => readFile(path.join(repoRoot, p), 'utf8');
    const [controlsSrc, loadHelpSrc, viewerSrc, postSrc, rendererAdapterSrc] = await Promise.all([
      rText('packages/render-core/src/viewer/orbit.ts'),
      rText('packages/library/sdk/three/core/helpers.ts'),
      rText('scripts/landing/viewer.js'),
      rText('packages/library/sdk/three/core/worldPost.ts'),
      rText('packages/library/sdk/three/adapters/v185/rendererAdapter.ts'),
    ]);
    assert.match(controlsSrc, /computeWorldFrustumPlanes/);
    assert.match(loadHelpSrc, /near:\s*0\.25/);
    assert.match(controlsSrc, /cameraSpawn/);
    assert.equal(/bindLegacyDomControls/.test(viewerSrc), false);
    assert.equal(/captureOpaque|collectPostWater/.test(postSrc), false);
    assert.match(postSrc, /__ashfoxWaterPostRegistry/);
    assert.match(postSrc, /blitTargets/);
    assert.match(rendererAdapterSrc, /blitFramebuffer/);
    assert.match(postSrc, /WATER_COMPOSITE_LAYER/);
  }

  // Foundational Pillar 1 regression: canonical loadWorld + loadChunk self-binds __ashfoxTerrainArr BEFORE atmosphere is attached
  {
    const atlas = new THREE.DataTexture(
      new Uint8Array(32 * 16 * 4).fill(180),
      32,
      16,
      THREE.RGBAFormat,
    );
    atlas.needsUpdate = true;
    const arrMeta = { cols: 2, rows: 1, tilePx: 16, pomDepthM: [0.03, 0.03], layerCount: 2 };
    const terrainMats = [0, 1, 2].map(() =>
      Object.assign(new THREE.MeshStandardMaterial({ name: 'world_terrain', map: atlas }), {
        userData: { ashfoxTerrainArray: arrMeta },
      }),
    );
    const leafMat = new THREE.MeshStandardMaterial({ name: 'world_leaf_block' });
    const mk = (name, geo, mat) => Object.assign(new THREE.Mesh(geo, mat), { name });
    const atmoScene = new THREE.Scene();
    const rtPillar = createAshfoxRuntime({
      scene: atmoScene,
      fetchFn: async (url) =>
        String(url).endsWith('pillar1.world.json')
          ? worldManifestResponse('pillar1', 2, [{ cx: 0, cz: 0, file: 'c_0_0.glb' }])
          : new Response(null, { status: 404 }),
      loader: {
        loadAsync: async () => {
          const g = new THREE.Group();
          [0, 1, 2].forEach((t) => {
            const tier = Object.assign(new THREE.Group(), {
              name: `c_0_0_LOD${t}`,
              userData: { ashfoxTier: t },
            });
            tier.add(mk(`c_0_0_lod${t}`, new THREE.PlaneGeometry(4, 4), terrainMats[t]));
            g.add(tier);
          });
          g.add(mk('oak_tree_LOD0', new THREE.BoxGeometry(1, 1, 1), leafMat));
          return { scene: g, animations: [] };
        },
      },
    });
    try {
      const world = await rtPillar.loadWorld('https://cdn.example/worlds/p/pillar1.world.json', {
        streamSidecars: false,
        enableAtmosphere: false,
        enablePost: false,
      });
      await world.loadChunk(0, 0);
      const lodMats = [0, 1, 2].map((t) => {
        const mesh = world.root.getObjectByName(`c_0_0_lod${t}`);
        assert.ok(
          mesh?.material?.userData?.__ashfoxTerrainArr instanceof THREE.DataArrayTexture,
          `LOD${t} terrain arr bound`,
        );
        return mesh.material;
      });
      assert.equal(lodMats[1], lodMats[2], 'LOD1 and LOD2 share canonical material');
      assert.notEqual(lodMats[0], lodMats[1], 'LOD0 keeps distinct material from LOD1/2');
      assert.ok(world.root.getObjectByName('c_0_0_lod0'));
      const leafMesh = world.root.getObjectByName('oak_tree_LOD0');
      const floraShader = {
        uniforms: {},
        vertexShader: '#include <beginnormal_vertex>\n#include <begin_vertex>',
        fragmentShader: '#include <normal_fragment_begin>\n#include <lights_fragment_end>',
      };
      leafMesh.material.onBeforeCompile(floraShader, {});
      assert.ok(floraShader.uniforms.uSunDir?.value instanceof THREE.Vector3);
      const atmo = world.attachAtmosphere(undefined, new THREE.PerspectiveCamera());
      const noonDir = atmo.getSunDirection().clone();
      assert.ok(floraShader.uniforms.uSunDir.value.distanceTo(noonDir) < 1e-5);
      atmo.setStage({
        stage: 'sunset',
        sunElevationDeg: 7,
        sunAzimuthDeg: 255,
        skyColor: '#4c5f8c',
        horizonColor: '#f29e61',
        fogColor: '#d99c72',
        fogDensity: 0.004,
        ambientRgb: [0.35, 0.25, 0.22],
      });
      const sunsetDir = atmo.getSunDirection().clone();
      assert.ok(
        sunsetDir.distanceTo(noonDir) > 0.1 &&
          floraShader.uniforms.uSunDir.value.distanceTo(sunsetDir) < 1e-5,
      );
    } finally {
      rtPillar.dispose();
    }
  }

  console.log('viewer world cache-busting & horizon test passed');
} finally {
  await rm(tempDir, { recursive: true, force: true });
}

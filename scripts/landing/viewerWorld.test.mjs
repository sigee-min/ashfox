import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
require('../tests/tsRegister.js');
const THREE = require('three');
const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
const { MeshoptDecoder } = await import('three/addons/libs/meshopt_decoder.module.js');
const {
  sharedTexturePlugin,
  createAshfoxRuntime,
} = require('../../packages/library/sdk/three/adapters/v185/index.ts');
const { fetchGlbBuffer } = require('../../packages/render-core/src/glbBuffers.ts');
const { createLodController } = require('../../packages/render-core/src/lodController.ts');
const { readWorldManifest } = require('../../packages/library/sdk/spec/worldManifest.ts');
const { WORLD_WIRE_FIXTURE } = require('../../packages/engine-core/tests/project/worldwirefix.ts');
const {
  runBrowserModule,
  closeSharedChrome,
} = require('../../packages/engine-core/tests/support/chromeHarness.ts');

const manifestResp = (id, cpa, chunks, extra = {}) =>
  new Response(
    JSON.stringify(
      readWorldManifest({
        ...WORLD_WIRE_FIXTURE,
        id,
        size: cpa * 64,
        chunkSize: 64,
        chunksPerAxis: cpa,
        chunks,
        ...extra,
      }),
    ),
    { status: 200 },
  );
const heightResp = () =>
  new Response(new Uint8Array(WORLD_WIRE_FIXTURE.heightBin.samplesPerAxis ** 2 * 2), {
    status: 200,
  });

try {
  // 1. Pure data: query-string cache busting & quantized scaled horizon drawRange.
  const seenFetch = [];
  const seenGlb = [];
  const rtA = createAshfoxRuntime({
    scene: new THREE.Scene(),
    fetchFn: async (u) => {
      seenFetch.push(String(u));
      return String(u).includes('a.world.json')
        ? manifestResp('a', 1, [{ cx: 0, cz: 0 }], {
            horizonFile: 'world_horizon.glb',
          })
        : heightResp();
    },
    loader: {
      loadAsync: async (u) => {
        seenGlb.push(u);
        const g = new THREE.Group();
        if (u.includes('world_horizon.glb')) {
          const geom = new THREE.BufferGeometry();
          geom.setAttribute(
            'position',
            new THREE.Float32BufferAttribute(
              [-0.1, 0, -0.1, 0.1, 0, -0.1, 0.1, 0, 0.1, 0.5, 0, 0.5, 1, 0, 0.5, 1, 0, 1],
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
    const hz = worldA.root.getObjectByName('world_horizon')?.children[0];
    assert.ok(hz && hz.visible && hz.geometry.drawRange.count === 3);
    assert.ok(seenGlb.includes('https://cdn.example/worlds/a/world_horizon.glb?v=hash999'));
    assert.ok(seenGlb.includes('https://cdn.example/worlds/a/chunks/c_0_0.glb?v=hash999'));
    assert.ok(seenFetch.includes('https://cdn.example/worlds/a/chunks/c_0_0.height.bin?v=hash999'));
  } finally {
    rtA.dispose();
  }

  // 2. Pure data: sharedTexturePlugin preserves URL modifier query strings.
  globalThis.self ??= globalThis;
  const vDecoded = [];
  const vMgr = new THREE.LoadingManager();
  vMgr.setURLModifier((u) => (/^(blob:|data:)/i.test(u) || u.includes('?') ? u : `${u}?v=hash999`));
  vMgr.addHandler(/\.png(\?|$)/, {
    load: (u, onLoad) => {
      vDecoded.push(u);
      onLoad(new THREE.Texture());
    },
  });
  const vLoader = new GLTFLoader(vMgr)
    .setMeshoptDecoder(MeshoptDecoder)
    .register(sharedTexturePlugin);
  await (
    await vLoader.parseAsync(
      JSON.stringify({
        asset: { version: '2.0' },
        images: [{ uri: 'textures/terrain_base.png' }],
        textures: [{ source: 0 }],
      }),
      'https://cdn.example/worlds/a/chunks/',
    )
  ).parser.getDependency('texture', 0);
  assert.ok(
    vDecoded.includes('https://cdn.example/worlds/a/chunks/textures/terrain_base.png?v=hash999'),
  );

  // 3. Pure data: 64MB LRU GLB buffer cache eviction.
  const prevFetch = globalThis.fetch;
  const half = 32 * 1024 * 1024;
  let fetches = 0;
  globalThis.fetch = async (u) => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    arrayBuffer: async () => ((fetches += 1), new ArrayBuffer(u.endsWith('c.glb') ? 1 : half)),
  });
  try {
    const b1 = await fetchGlbBuffer('https://cache.test/a.glb');
    const b2 = await fetchGlbBuffer('https://cache.test/b.glb');
    assert.equal(await fetchGlbBuffer('https://cache.test/a.glb'), b1);
    await fetchGlbBuffer('https://cache.test/c.glb');
    await fetchGlbBuffer('https://cache.test/a.glb');
    assert.equal(fetches, 3);
    await fetchGlbBuffer('https://cache.test/b.glb');
    assert.equal(fetches, 4);
    assert.equal(b2.byteLength, half);
  } finally {
    globalThis.fetch = prevFetch;
  }

  // 4. Pure data: O(1) incremental LOD stats parity.
  {
    const countVisible = (root) => {
      let triangles = 0,
        vertices = 0;
      const visit = (o) => {
        if (!o.visible) return;
        if (o.isMesh && o.geometry?.attributes?.position) {
          const cnt = o.isInstancedMesh ? o.count : 1;
          vertices += o.geometry.attributes.position.count * cnt;
          triangles += Math.round(
            ((o.geometry.index ? o.geometry.index.count : o.geometry.attributes.position.count) /
              3) *
              cnt,
          );
        }
        for (const c of o.children) visit(c);
      };
      visit(root);
      return [triangles, vertices];
    };
    const worldRoot = Object.assign(new THREE.Group(), {
      userData: { worldMeta: { size: 128 } },
    });
    worldRoot.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial()));
    for (let cx = 0; cx < 2; cx += 1) {
      const ch = Object.assign(new THREE.Group(), { name: `c_${cx}_0` });
      ch.position.set(cx * 64, 0, 0);
      ch.add(
        Object.assign(
          new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial()),
          { name: `c_${cx}_0_LOD0` },
        ),
        Object.assign(
          new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial()),
          { name: `c_${cx}_0_LOD1` },
        ),
        Object.assign(
          new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial()),
          { name: `c_${cx}_0_LOD2` },
        ),
      );
      worldRoot.add(ch);
    }
    const lod = createLodController();
    lod.attachModel(worldRoot, new THREE.Box3().setFromObject(worldRoot));
    for (const pos of [
      new THREE.Vector3(0, 5, 0),
      new THREE.Vector3(64, 5, 110),
      new THREE.Vector3(32, 10, 300),
    ]) {
      lod.update(pos);
      const s = lod.getState();
      assert.deepEqual([s.triangles, s.vertices], countVisible(worldRoot));
    }
    for (const mode of ['LOD0', 'LOD1', 'LOD2', 'auto']) {
      const s = lod.setLod(mode);
      assert.deepEqual([s.triangles, s.vertices], countVisible(worldRoot));
    }
    lod.reset();
  }

  // 5. Real Chrome WebGL2: worldStream texture upload, worldPost toneMapping save/restore & terrain/leaf sun sync.
  const gpu = await runBrowserModule(
    `
    import * as THREE from 'three';
    import { readWorldManifest } from './packages/library/sdk/spec/worldManifest';
    import { createAshfoxRuntime, createAshfoxWorldPost } from './packages/library/sdk/three/adapters/v185';
    export async function run(payload: { fixture: any }) {
      const eq = (a: unknown, b: unknown, m: string) => { if (a !== b) throw new Error(m + ': ' + a + ' !== ' + b); };
      const ok = (c: unknown, m: string) => { if (!c) throw new Error(m); };
      const renderer = new THREE.WebGLRenderer({ antialias: false });
      renderer.setSize(64, 64, false);
      renderer.debug.onShaderError = (gl, _p, vs, fs) => { throw new Error('Shader error: ' + gl.getShaderInfoLog(vs) + ' ' + gl.getShaderInfoLog(fs)); };
      const mResp = (id: string, cpa: number, chunks: any[], extra: any = {}) =>
        new Response(JSON.stringify(readWorldManifest({ ...payload.fixture, id, size: cpa * 64, chunkSize: 64, chunksPerAxis: cpa, chunks, ...extra })), { status: 200 });
      const hResp = () => new Response(new Uint8Array(payload.fixture.heightBin.samplesPerAxis ** 2 * 2), { status: 200 });
      try {
        // 5a. worldStream concurrency <= 4 + single canonical flora texture GPU upload.
        {
          const manifestChunks = [0, 1, 2].flatMap((cx) => [0, 1].map((cz) => ({ cx, cz })));
          const cam = new THREE.PerspectiveCamera(50, 1, 0.1, 500);
          cam.position.set(-64, 10, -64); cam.lookAt(128, 0, -64); cam.updateMatrixWorld(true);
          let active = 0, peak = 0;
          const scene = new THREE.Scene();
          const rt = createAshfoxRuntime({
            scene, renderer, camera: cam,
            fetchFn: async (u) => String(u).includes('stream.world.json')
              ? mResp('stream', 3, manifestChunks, { horizonFile: 'world_horizon.glb', canopyFile: 'world_canopy.glb' })
              : hResp(),
            loader: {
              loadAsync: async (u) => {
                const g = new THREE.Group();
                if (u.includes('horizon') || u.includes('canopy')) return { scene: g, animations: [] };
                active += 1; peak = Math.max(peak, active);
                await new Promise((r) => setTimeout(r, 4));
                active -= 1;
                const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1); tex.needsUpdate = true;
                const mat = Object.assign(new THREE.MeshStandardMaterial({ name: 'world_flora_mask', map: tex }), { userData: { ashfoxFlora: { windSway: true } } });
                g.add(Object.assign(new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat), { name: 'chunk_flora' }));
                return { scene: g, animations: [] };
              },
            },
          });
          const world = await rt.loadWorld('https://cdn.example/worlds/s/stream.world.json', { camera: cam, streamSidecars: true, enableAtmosphere: false, enablePost: false });
          ok(world.root.getObjectByName('world_horizon') && world.root.getObjectByName('world_canopy'), 'sidecars');
          await world.streamAround(cam, 240);
          ok(peak <= 4, 'concurrency <= 4');
          eq(renderer.info.memory.textures, 1, 'flora texture uploaded once');
          renderer.render(scene, cam);
          rt.dispose();
        }
        // 5b. createAshfoxWorldPost saves & restores caller toneMapping / exposure.
        {
          renderer.toneMapping = THREE.ReinhardToneMapping; renderer.toneMappingExposure = 0.9;
          const post = createAshfoxWorldPost(renderer, new THREE.Scene());
          post.setEnabled(true); post.render(new THREE.PerspectiveCamera()); post.setEnabled(false);
          eq(renderer.toneMapping, THREE.ReinhardToneMapping, 'disable toneMapping');
          eq(renderer.toneMappingExposure, 0.9, 'disable exposure');
          post.dispose();
          eq(renderer.toneMapping, THREE.ReinhardToneMapping, 'dispose toneMapping');
          eq(renderer.toneMappingExposure, 0.9, 'dispose exposure');
        }
        // 5c. Pillar 1: loadWorld+loadChunk binds __ashfoxTerrainArr, shares LOD1/2, leaf uSunDir tracks sunset.
        {
          const atlas = new THREE.DataTexture(new Uint8Array(32 * 16 * 4).fill(180), 32, 16, THREE.RGBAFormat); atlas.needsUpdate = true;
          const arrMeta = { cols: 2, rows: 1, tilePx: 16, pomDepthM: [0.03, 0.03], layerCount: 2 };
          const terrainMats = [0, 1, 2].map(() => Object.assign(new THREE.MeshStandardMaterial({ name: 'world_terrain', map: atlas }), { userData: { ashfoxTerrainArray: arrMeta } }));
          const leafMat = new THREE.MeshStandardMaterial({ name: 'world_leaf_block' });
          const scene = new THREE.Scene();
          const rt = createAshfoxRuntime({
            scene, renderer,
            fetchFn: async (u) => String(u).endsWith('pillar1.world.json') ? mResp('pillar1', 2, [{ cx: 0, cz: 0, file: 'c_0_0.glb' }]) : new Response(null, { status: 404 }),
            loader: {
              loadAsync: async () => {
                const g = new THREE.Group();
                [0, 1, 2].forEach((t) => {
                  const tier = Object.assign(new THREE.Group(), { name: 'c_0_0_LOD' + t, userData: { ashfoxTier: t } });
                  tier.add(Object.assign(new THREE.Mesh(new THREE.PlaneGeometry(4, 4), terrainMats[t]), { name: 'c_0_0_lod' + t }));
                  g.add(tier);
                });
                g.add(Object.assign(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), leafMat), { name: 'oak_tree_LOD0' }));
                return { scene: g, animations: [] };
              },
            },
          });
          const world = await rt.loadWorld('https://cdn.example/worlds/p/pillar1.world.json', { streamSidecars: false, enableAtmosphere: false, enablePost: false });
          await world.loadChunk(0, 0);
          const lodMats = [0, 1, 2].map((t) => {
            const m = world.root.getObjectByName('c_0_0_lod' + t) as THREE.Mesh;
            ok((m.material as THREE.Material).userData.__ashfoxTerrainArr instanceof THREE.DataArrayTexture, 'LOD' + t + ' arr');
            return m.material;
          });
          eq(lodMats[1], lodMats[2], 'LOD1/2 share material'); ok(lodMats[0] !== lodMats[1], 'LOD0 distinct');
          const leafMesh = world.root.getObjectByName('oak_tree_LOD0') as THREE.Mesh;
          let uSunDir: { value: THREE.Vector3 } | undefined;
          const prev = (leafMesh.material as THREE.Material).onBeforeCompile;
          (leafMesh.material as THREE.Material).onBeforeCompile = function (sh, r) { prev.call(this, sh, r); uSunDir = sh.uniforms.uSunDir; };
          const cam = new THREE.PerspectiveCamera(50, 1, 0.25, 400); cam.position.set(0, 2, 5);
          renderer.render(scene, cam);
          ok(uSunDir?.value instanceof THREE.Vector3, 'leaf uSunDir bound');
          const atmo = world.attachAtmosphere(renderer, cam);
          const noonDir = atmo.getSunDirection().clone();
          ok(uSunDir!.value.distanceTo(noonDir) < 1e-5, 'uSunDir matches noon');
          atmo.setStage({ stage: 'sunset', sunElevationDeg: 7, sunAzimuthDeg: 255, skyColor: '#4c5f8c', horizonColor: '#f29e61', fogColor: '#d99c72', fogDensity: 0.004, ambientRgb: [0.35, 0.25, 0.22] });
          const sunsetDir = atmo.getSunDirection().clone();
          ok(sunsetDir.distanceTo(noonDir) > 0.1 && uSunDir!.value.distanceTo(sunsetDir) < 1e-5, 'uSunDir tracks sunset');
          rt.dispose(); atlas.dispose();
        }
        return { ok: true, glErr: renderer.getContext().getError() };
      } finally { renderer.dispose(); renderer.forceContextLoss(); }
    }
    `,
    { fixture: WORLD_WIRE_FIXTURE },
    repoRoot,
  );
  assert.equal(gpu.ok, true);
  assert.equal(gpu.glErr, 0);
  console.log(
    'viewerWorld: cache-busting, LRU, LOD & real Chrome WebGL2 streaming/post/sun verified',
  );
} finally {
  await closeSharedChrome();
}

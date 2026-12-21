import { unzipSync } from 'fflate';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
require('../tests/tsRegister.js');
const { fetchGlbBuffer } = require('../../packages/render-core/src/glbBuffers.ts');
const { worldChunkFile } = require('../../packages/library/sdk/spec/worldManifest.ts');
const { WORLD_WIRE_FIXTURE } = require('../../packages/engine-core/tests/project/worldwirefix.ts');
const {
  runBrowserModule,
  closeSharedChrome,
} = require('../../packages/engine-core/tests/support/chromeHarness.ts');
const { buildEntryRecord } = require('./build/catalog.js');
const { collectWorldPackage } = require('./build/compile.js');
const {
  WORLD_PART_MAX_BYTES,
  assembleWorldZip,
  openWorldDelivery,
  validateWorldDelivery,
} = require('./worldDelivery.js');

const sha = (b) => createHash('sha256').update(b).digest('hex');
const invFile = (p, b, base, map) => {
  const [pre, sha256, h] = [`/media/catalog/${base}/${p}`, sha(b), b.length >> 1];
  if (!map) return { path: p, size: b.length, sha256, url: `${pre}?v=${sha256.slice(0, 12)}` };
  const mk = (c, i) => {
    const url = `${pre}.part-00${i}.bin`;
    map[url] = c.toString('base64');
    return { url: `${url}?v=${sha(c).slice(0, 12)}`, size: c.length, sha256: sha(c) };
  };
  return { path: p, size: b.length, sha256, parts: [b.subarray(0, h), b.subarray(h)].map(mk) };
};

const makeMinimalGlb = (triangles, tex) => {
  const [n, bl] = [triangles * 3, triangles * 36];
  const raw = Buffer.from(
    JSON.stringify({
      asset: { version: '2.0' },
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, ...(tex && { material: 0 }) }] }],
      accessors: [{ count: n, type: 'VEC3', componentType: 5126, ...(tex && { bufferView: 0 }) }],
      ...(tex && {
        materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
        textures: [{ source: 0 }],
        images: [{ uri: tex }],
        buffers: [{ byteLength: bl }],
        bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: bl }],
      }),
    }),
  );
  const json = Buffer.concat([raw, Buffer.alloc((4 - (raw.length % 4)) % 4, 0x20)]);
  const bin = tex ? [Buffer.from([bl, 0, 0, 0, 66, 73, 78, 0]), Buffer.alloc(bl)] : [];
  const header = Buffer.alloc(20);
  header.write('glTF', 0, 'ascii');
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(20 + json.length + (tex ? 8 + bl : 0), 8);
  header.writeUInt32LE(json.length, 12);
  header.writeUInt32LE(0x4e4f534a, 16);
  return Buffer.concat([header, json, ...bin]);
};

// 1. World compile canonical chunk paths, archive publication & missing-texture rejection.
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-world-compile-test-'));
try {
  const write = (dir, rel, bytes) => {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, bytes);
  };
  const world = {
    id: 'harbor_keep',
    outputRelDir: 'worlds/harbor-keep',
    size: 192,
    coords: [
      [0, 0],
      [2, 1],
    ],
  };
  const dir = path.join(tempRoot, world.id);
  write(
    dir,
    `${world.id}.world.json`,
    Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        id: world.id,
        size: world.size,
        chunkSize: 64,
        chunksPerAxis: world.size / 64,
        horizonFile: 'world_horizon.glb',
        canopyFile: 'canopy.glb',
        textureFiles: ['textures/terrain_base.png'],
        chunks: world.coords.map(([cx, cz]) => ({ cx, cz })),
      }),
    ),
  );
  write(dir, 'canopy.glb', makeMinimalGlb(3));
  write(dir, 'world_horizon.glb', makeMinimalGlb(2));
  const bigTex = Buffer.alloc(WORLD_PART_MAX_BYTES + 1024, 0x5a);
  write(dir, 'textures/terrain_base.png', bigTex);
  for (const [cx, cz] of world.coords) {
    write(dir, worldChunkFile(cx, cz, 'glb'), makeMinimalGlb(1));
    write(dir, worldChunkFile(cx, cz, 'nav'), Buffer.from([1]));
    write(dir, worldChunkFile(cx, cz, 'meta'), Buffer.from(`{"cx":${cx},"cz":${cz}}`));
    write(dir, worldChunkFile(cx, cz, 'height'), Buffer.from([0, 0, 255, 255]));
  }
  const files = fs
    .readdirSync(dir, { recursive: true })
    .filter((f) => fs.statSync(path.join(dir, f)).isFile())
    .map((f) => f.split(path.sep).join('/'));
  write(dir, 'unlisted.txt', Buffer.from('outside'));
  const pkg = collectWorldPackage({ directory: dir, files }, world.outputRelDir);
  assert.deepEqual([pkg.worldMeta.chunks, pkg.worldMeta.triangles], [2, 7]);
  const outDir = path.join(tempRoot, 'catalog');
  const compiled = new Map([
    [world.id, { ...pkg, domain: 'world', sourcePath: 'docs/world.ashfox' }],
  ]);
  const record = buildEntryRecord(world, compiled, { outDir });
  const baseUrl = 'https://t.local';
  const rel = (u) => path.join(outDir, new URL(u, baseUrl).pathname.slice(15));
  const inv = validateWorldDelivery(
    JSON.parse(fs.readFileSync(rel(record.deliveryHref), 'utf8')),
    world.id,
  );
  const texPath = 'textures/terrain_base.png';
  const texEntry = inv.files.find((f) => f.path === texPath);
  assert.equal(record.downloadHref, undefined);
  assert.equal(buildEntryRecord(world, compiled, { outDir }).deliveryHref, record.deliveryHref);
  assert.ok(!fs.existsSync(path.join(outDir, `${world.outputRelDir}.zip`)));
  assert.ok(!fs.existsSync(path.join(outDir, world.outputRelDir, texPath)));
  assert.equal(texEntry.parts.length, 2);
  assert.throws(() => validateWorldDelivery({ ...inv, files: [{ ...texEntry, path: '../x' }] }));
  assert.throws(() =>
    validateWorldDelivery({
      ...inv,
      files: [{ ...texEntry, parts: [...texEntry.parts].reverse() }],
    }),
  );
  const localFetch = async (u) =>
    fs.existsSync(rel(u))
      ? new Response(fs.readFileSync(rel(u)))
      : new Response(null, { status: 404 });
  const { blob } = await assembleWorldZip(`${baseUrl}${record.deliveryHref}`, {
    fetchFn: localFetch,
  });
  const entries = unzipSync(new Uint8Array(await blob.arrayBuffer()));
  assert.ok(
    Object.keys(entries).length === files.length &&
      !Object.keys(entries).some((k) => k.includes('.part-')),
  );
  assert.deepEqual(Buffer.from(entries[`${world.outputRelDir}/${texPath}`]), bigTex);
  const dlv = await openWorldDelivery(`${baseUrl}${record.deliveryHref}`, { fetchFn: localFetch });
  const texBlob = await dlv.ensureBlobUrl(texPath);
  assert.equal(
    dlv.resolveBlobUrl(`${baseUrl}/media/catalog/${world.outputRelDir}/${texPath}?v=old`),
    texBlob,
  );
  dlv.dispose();
  const zUrl = `${baseUrl}${record.deliveryHref}`;
  const zipSha = sha(Buffer.from(await blob.arrayBuffer()));
  const zRun = `const f=require('node:fs'),p=require('node:path');require('./scripts/landing/worldDelivery.js').assembleWorldZip(${JSON.stringify(zUrl)},{fetchFn:async x=>{const d=p.join(${JSON.stringify(outDir)},new URL(x,${JSON.stringify(baseUrl)}).pathname.slice(15));return f.existsSync(d)?new Response(f.readFileSync(d)):new Response(null,{status:404});}}).then(async({blob})=>process.stdout.write(require('node:crypto').createHash('sha256').update(Buffer.from(await blob.arrayBuffer())).digest('hex')));`;
  const runTz = (TZ) =>
    execFileSync(process.execPath, ['-e', zRun], { env: { ...process.env, TZ } });
  for (const TZ of ['UTC', 'America/Los_Angeles', 'Asia/Seoul'])
    assert.equal(String(runTz(TZ)), zipSha);
  const badInv = JSON.stringify({ ...inv, files: [{ ...texEntry, sha256: '0'.repeat(64) }] });
  const badPart = async (u) => {
    const r = await localFetch(u);
    const b = String(u).includes('.part-000.bin') && Buffer.from(await r.arrayBuffer());
    return b ? ((b[0] ^= 0xff), new Response(b)) : r;
  };
  for (const fetchFn of [
    (u) => (/delivery\.json/u.test(u) ? new Response(badInv) : localFetch(u)),
    badPart,
  ]) {
    const prog = [];
    const opts = { fetchFn, onProgress: (p) => prog.push(p) };
    await assert.rejects(assembleWorldZip(zUrl, opts), /Digest mismatch/u);
    assert.ok(!prog.includes(1));
    const bad = await openWorldDelivery(zUrl, { fetchFn });
    await assert.rejects(bad.ensureBlobUrl(texPath), /Digest mismatch/u);
    bad.dispose();
  }
  const [reqs, rev, prevR] = [[], [], URL.revokeObjectURL];
  const xb = `${baseUrl}/media/catalog/${world.outputRelDir}`;
  const [vA, vB] = ['aaaaaaaaaaaa', 'bbbbbbbbbbbb'];
  const bs = [Buffer.from('A'), Buffer.from('B')];
  const es = bs.map((b) => invFile('x.bin', b, world.outputRelDir));
  const vFetch = async (u) => {
    const s = String(u);
    const i = +(s.includes(vB) || s.includes(es[1].sha256.slice(0, 12)));
    reqs.push(s);
    const body = /delivery\.json/u.test(s) ? JSON.stringify({ ...inv, files: [es[i]] }) : bs[i];
    return new Response(body);
  };
  const openV = (p, signal) => openWorldDelivery(`${xb}/${p}`, { fetchFn: vFetch, signal });
  URL.revokeObjectURL = (u) => rev.push(u);
  try {
    const [a, bc] = [await openV(`x.world.json?v=${vA}&e=1#f`), new AbortController()];
    const pb = openV(`delivery.json?v=${vA}&z=2#h`, bc.signal);
    bc.abort();
    const ae = { name: 'AbortError' };
    const [, , c, d] = await Promise.all([
      assert.rejects(assembleWorldZip(zUrl, { fetchFn: localFetch, signal: bc.signal }), ae),
      assert.rejects(pb, ae),
      openV(`delivery.json?v=${vA}`),
      openV(`x.world.json?v=${vB}`),
    ]);
    assert.deepEqual(reqs, [`${xb}/delivery.json?v=${vA}`, `${xb}/delivery.json?v=${vB}`]);
    const [uA, uC, uD] = await Promise.all([a, c, d].map((r) => r.ensureBlobUrl('x.bin')));
    assert.equal(uA, uC);
    assert.ok(uA !== uD && c.inventory.files[0].sha256 !== d.inventory.files[0].sha256);
    const revs = [a, c, d].map((x) => (x.dispose(), [...rev]));
    assert.deepEqual(revs, [[], [uA], [uA, uD]]);
    (await openV(`delivery.json?v=${vA}`)).dispose();
    assert.equal(reqs.filter((r) => /delivery\.json/u.test(r)).length, 3);
  } finally {
    URL.revokeObjectURL = prevR;
  }
  fs.unlinkSync(path.join(dir, texPath));
  assert.throws(
    () => collectWorldPackage({ directory: dir, files }, world.outputRelDir),
    /terrain_base.png/u,
  );
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

try {
  // 2. 64MB LRU GLB buffer cache eviction.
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
    await fetchGlbBuffer('https://cache.test/b.glb');
    assert.equal(await fetchGlbBuffer('https://cache.test/a.glb'), b1);
    await fetchGlbBuffer('https://cache.test/c.glb');
    await fetchGlbBuffer('https://cache.test/a.glb');
    assert.equal(fetches, 3);
    await fetchGlbBuffer('https://cache.test/b.glb');
    assert.equal(fetches, 4);
  } finally {
    globalThis.fetch = prevFetch;
  }

  // 3. Real Chrome WebGL2: worldStream texture upload, terrain array & leaf uSunDir noon-to-sunset sync.
  const mpMap = {};
  const b64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const mpFiles = [
    invFile('textures/t.png', Buffer.from(b64, 'base64'), 'worlds/mp', mpMap),
    invFile('world.glb', makeMinimalGlb(1, 'textures/t.png'), 'worlds/mp', mpMap),
  ];
  const gpu = await runBrowserModule(
    `
    import * as THREE from 'three';
    import { readWorldManifest } from './packages/library/sdk/spec/worldManifest';
    import { createAshfoxRuntime } from './packages/library/sdk/three/adapters/v185';
    import { loadGlbFromCache } from './packages/render-core/src/glbCache';
    import { openWorldDelivery } from './scripts/landing/worldDelivery.js';
    export async function run(payload: { fixture: any; mpFiles: any[]; mpMap: Record<string, string> }) {
      const eq = (a: unknown, b: unknown, m: string) => { if (a !== b) throw new Error(m + ': ' + a + ' !== ' + b); };
      const ok = (c: unknown, m: string) => { if (!c) throw new Error(m); };
      const renderer = new THREE.WebGLRenderer({ antialias: false });
      renderer.setSize(64, 64, false);
      renderer.debug.onShaderError = (gl, _p, vs, fs) => { throw new Error('Shader error: ' + gl.getShaderInfoLog(vs) + ' ' + gl.getShaderInfoLog(fs)); };
      const mResp = (id: string, cpa: number, chunks: any[], extra: any = {}) =>
        new Response(JSON.stringify(readWorldManifest({ ...payload.fixture, id, size: cpa * 64, chunkSize: 64, chunksPerAxis: cpa, chunks, ...extra })), { status: 200 });
      const hResp = () => new Response(new Uint8Array(payload.fixture.heightBin.samplesPerAxis ** 2 * 2), { status: 200 });
      try {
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
          const world = await rt.loadWorld('https://cdn.example/worlds/s/stream.world.json', { camera: cam, streamSidecars: true, enableAtmosphere: false });
          ok(world.root.getObjectByName('world_horizon') && world.root.getObjectByName('world_canopy'), 'sidecars');
          const texturesBefore = renderer.info.memory.textures;
          const loaded = await world.streamAround(cam, 240);
          eq(loaded.length, manifestChunks.length, 'all chunks streamed');
          ok(peak <= 4, 'concurrency <= 4');
          eq(renderer.info.memory.textures - texturesBefore, 1, 'flora texture uploaded once');
          renderer.render(scene, cam);
          rt.dispose();
        }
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
          const world = await rt.loadWorld('https://cdn.example/worlds/p/pillar1.world.json', { streamSidecars: false, enableAtmosphere: false });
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
        {
          const seen: string[] = [];
          const o = 'https://t.local/media/catalog/worlds/mp/';
          const fetchFn = async (u: RequestInfo | URL) => {
            const p = new URL(String(u), o).pathname; seen.push(p);
            if (p.endsWith('/delivery.json')) return new Response(JSON.stringify({ schemaVersion: 1, id: 'mp', baseDir: 'worlds/mp', files: payload.mpFiles }));
            return payload.mpMap[p] ? new Response(Uint8Array.from(atob(payload.mpMap[p]), (c) => c.charCodeAt(0))) : new Response(null, { status: 404 });
          };
          const dlv = await openWorldDelivery(o + 'delivery.json?v=dddddddddddd', { fetchFn, loadGlbImpl: loadGlbFromCache });
          let hasTex = false;
          (await dlv.loadGlb(o + 'world.glb')).scene.traverse((n: any) => { if (n.material?.map) hasTex = true; });
          ok(hasTex && !seen.includes('/media/catalog/worlds/mp/world.glb') && !seen.includes('/media/catalog/worlds/mp/textures/t.png'), 'multipart glb');
          dlv.dispose();
        }
        return { ok: true, glErr: renderer.getContext().getError() };
      } finally { renderer.dispose(); renderer.forceContextLoss(); }
    }
    `,
    { fixture: WORLD_WIRE_FIXTURE, mpFiles, mpMap },
    repoRoot,
  );
  assert.equal(gpu.ok, true);
  assert.equal(gpu.glErr, 0);
  console.log('viewerWorld: compile, LRU & WebGL2 streaming/sun verified');
} finally {
  await closeSharedChrome();
}

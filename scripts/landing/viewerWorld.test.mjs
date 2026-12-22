import { buildSync } from 'esbuild';
import { unzipSync } from 'fflate';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
require('../tests/tsRegister.js');
const { acquireGlbBuffer } = require('../../packages/render-core/src/glbBuffers.ts');
const { worldChunkFile } = require('../../packages/library/sdk/spec/worldManifest.ts');
const { WORLD_WIRE_FIXTURE } = require('../../packages/engine-core/tests/project/worldwirefix.ts');
const {
  getSharedChrome,
  closeSharedChrome,
} = require('../../packages/engine-core/tests/support/chromeHarness.ts');
const { buildEntryRecord } = require('./build/catalog.js');
const { collectWorldPackage } = require('./build/compile.js');
const spec = require('../../packages/library/sdk/spec/worldDelivery.ts');
const { WORLD_PART_MAX_BYTES, validateWorldDelivery } = spec;
const {
  assembleWorldZip,
  openWorldDelivery,
} = require('../../packages/library/sdk/three/adapters/v185/index.ts');
const sha = (b) => createHash('sha256').update(b).digest('hex');
const invFile = (p, b, base, map) => {
  const [sha256, mediaType, h] = [sha(b), spec.mediaTypeForDeliveryPath(p), b.length >> 1];
  if (!map) return { path: p, mediaType, size: b.length, sha256 };
  const parts = [b.subarray(0, h), b.subarray(h)].map((c, i) => {
    const pp = spec.worldDeliveryPartPath(p, i);
    map[`/media/catalog/${base}/${pp}`] = c.toString('base64');
    return { index: i, path: pp, offset: i * h, size: c.length, sha256: sha(c) };
  });
  return { path: p, mediaType, size: b.length, sha256, parts };
};
const makeInv = (id, layout, fs0) => {
  const files = [...fs0].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const generation = sha(spec.worldDeliveryGenerationPayload(id, layout, files));
  return { format: spec.WORLD_DELIVERY_FORMAT, version: 1, layout, id, generation, files };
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
  const inv = validateWorldDelivery(JSON.parse(fs.readFileSync(rel(record.deliveryHref), 'utf8')), {
    expectedId: world.id,
    expectedLayout: 'hosted',
  });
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
    prefix: world.outputRelDir,
  });
  const entries = unzipSync(new Uint8Array(await blob.arrayBuffer()));
  assert.ok(
    Object.keys(entries).length === files.length &&
      !Object.keys(entries).some((k) => k.includes('.part-')),
  );
  assert.deepEqual(Buffer.from(entries[`${world.outputRelDir}/${texPath}`]), bigTex);
  const dlv = await openWorldDelivery(`${baseUrl}${record.deliveryHref}`, { fetchFn: localFetch });
  const texUrl = `${baseUrl}/media/catalog/${world.outputRelDir}/${texPath}?v=old`;
  const texLease = await dlv.acquireBlobUrl(texPath);
  assert.equal(dlv.resolveBlobUrl(texUrl), texLease.url);
  assert.equal((texLease.release(), dlv.resolveBlobUrl(texUrl)), texUrl);
  dlv.dispose();
  const zUrl = `${baseUrl}${record.deliveryHref}`;
  const zipSha = sha(Buffer.from(await blob.arrayBuffer()));
  const zRun = `const f=require('node:fs'),p=require('node:path');require('./scripts/tests/tsRegister.js').register();require('./packages/library/sdk/three/core/worldDelivery.ts').assembleWorldZip(${JSON.stringify(zUrl)},{prefix:${JSON.stringify(world.outputRelDir)},fetchFn:async x=>{const d=p.join(${JSON.stringify(outDir)},new URL(x,${JSON.stringify(baseUrl)}).pathname.slice(15));return f.existsSync(d)?new Response(f.readFileSync(d)):new Response(null,{status:404});}}).then(async({blob})=>process.stdout.write(require('node:crypto').createHash('sha256').update(Buffer.from(await blob.arrayBuffer())).digest('hex')));`;
  const runTz = (TZ) =>
    execFileSync(process.execPath, ['-e', zRun], { env: { ...process.env, TZ } });
  for (const TZ of ['UTC', 'America/Los_Angeles', 'Asia/Seoul'])
    assert.equal(String(runTz(TZ)), zipSha);
  const badInv = JSON.stringify({ ...inv, files: [{ ...texEntry, sha256: '0'.repeat(64) }] });
  const mutPart = (match, fn) => async (u) => {
    const r = await localFetch(u);
    return String(u).includes(match) ? new Response(fn(Buffer.from(await r.arrayBuffer()))) : r;
  };
  const badPart = mutPart('.part-000.bin', (b) => ((b[0] ^= 0xff), b));
  const truncPart = mutPart('.part-001.bin', (b) => b.subarray(1));
  const zCopy = (signal) =>
    assembleWorldZip(zUrl, { fetchFn: localFetch, prefix: world.outputRelDir, signal });
  for (const z of await Promise.all([zCopy(), zCopy()]))
    assert.equal(sha(Buffer.from(await z.blob.arrayBuffer())), zipSha);
  const [reqs, made, rev, prevC, prevR] = [[], [], [], URL.createObjectURL, URL.revokeObjectURL];
  const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
  let [failOnce, hold, releaseStale] = [true, false, null];
  URL.createObjectURL = (b) => ((b = prevC.call(URL, b)), made.push(b), b);
  URL.revokeObjectURL = (u) => rev.push(u);
  const xb = `${baseUrl}/media/catalog/${world.outputRelDir}`;
  const [vA, vB] = ['aaaaaaaaaaaa', 'bbbbbbbbbbbb'];
  const bs = [Buffer.from('A'), Buffer.from('B')];
  const es = bs.map((b) => invFile('x.bin', b, world.outputRelDir));
  const makeVFetch = (i) => async (u) => {
    const s = String(u);
    reqs.push(s);
    if (hold && !/delivery\.json/u.test(s))
      ((hold = false), await new Promise((r) => (releaseStale = r)));
    return new Response(
      /delivery\.json/u.test(s) ? JSON.stringify(makeInv(world.id, 'portable', [es[i]])) : bs[i],
    );
  };
  const [fA, fB] = [makeVFetch(0), makeVFetch(1)];
  const openV = (p, signal) =>
    openWorldDelivery(`${xb}/${p}`, { fetchFn: p.includes(vB) ? fB : fA, signal });
  const ae = { name: 'AbortError' };
  const ac = () => new AbortController();
  try {
    for (const [fetchFn, re] of [
      [
        (u) => (/delivery/u.test(u) ? new Response(badInv) : localFetch(u)),
        /generation mismatch/iu,
      ],
      [badPart, /Digest mismatch/u],
      [truncPart, /Size mismatch/u],
    ]) {
      const [prog, mc] = [[], made.length];
      await assert.rejects(
        assembleWorldZip(zUrl, {
          fetchFn,
          prefix: world.outputRelDir,
          onProgress: (p) => prog.push(p),
        }),
        re,
      );
      assert.ok(!prog.includes(1) && made.length === mc);
      if (re.test('Digest mismatch')) {
        const bad = await openWorldDelivery(zUrl, { fetchFn });
        await assert.rejects(bad.acquireBlobUrl(texPath), re);
        assert.equal(made.length === mc && bad.resolveBlobUrl(texUrl), texUrl);
        (assert.equal(made.length, rev.length), bad.dispose());
      }
    }
    const rDlv = await openWorldDelivery(zUrl, {
      maxConcurrency: 2,
      fetchFn: async (u) =>
        `${u}`.includes('.part-000.bin')
          ? failOnce
            ? ((failOnce = false), badPart(u))
            : (await tick(10), localFetch(u))
          : localFetch(u),
    });
    await assert.rejects(rDlv.acquireBlobUrl(texPath), /Digest mismatch/u);
    const okL = await rDlv.acquireBlobUrl(texPath);
    assert.deepEqual(Buffer.from(await (await fetch(okL.url)).arrayBuffer()), bigTex);
    (okL.release(), rDlv.dispose(), (made.length = rev.length = 0));
    const [a, bc, sc, pre] = [await openV(`x.world.json?v=${vA}&e=1#f`), ac(), ac(), ac()];
    const pb = openV(`delivery.json?v=${vA}&z=2#h`, bc.signal);
    (bc.abort(), pre.abort());
    const [, , c, d] = await Promise.all([
      assert.rejects(zCopy(bc.signal), ae),
      assert.rejects(pb, ae),
      openV(`delivery.json?v=${vA}`),
      openV(`x.world.json?v=${vB}`),
    ]);
    assert.deepEqual(reqs, [`${xb}/delivery.json?v=${vA}`, `${xb}/delivery.json?v=${vB}`]);
    const [lA, lC, lD] = await Promise.all([a, c, d].map((r) => r.acquireBlobUrl('x.bin')));
    assert.ok(lA.url === lC.url && lA.url !== lD.url);
    assert.notEqual(c.inventory.files[0].sha256, d.inventory.files[0].sha256);
    assert.deepEqual([(lA.release(), [...rev]), (lC.release(), [...rev])], [[], [lA.url]]);
    const [preR, preM] = [reqs.length, made.length];
    await assert.rejects(a.prepareBuffer(new ArrayBuffer(0), `${xb}/`, pre.signal), ae);
    assert.deepEqual([reqs.length, made.length], [preR, preM]);
    hold = true;
    const pStale = a.acquireBlobUrl('x.bin', { signal: sc.signal });
    (await tick(), sc.abort(), await assert.rejects(pStale, ae));
    const lFresh = await a.acquireBlobUrl('x.bin');
    (releaseStale?.(), await tick(), assert.equal(a.resolveBlobUrl(`${xb}/x.bin`), lFresh.url));
    (lFresh.release(), lD.release(), assert.equal(made.length, rev.length));
    ([a, c, d].forEach((x) => x.dispose()), (await openV(`delivery.json?v=${vA}`)).dispose());
    assert.equal(reqs.filter((r) => /delivery/u.test(r)).length, 3);
  } finally {
    ((URL.createObjectURL = prevC), (URL.revokeObjectURL = prevR));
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
  // 2. 64MB byte + count LRU GLB buffer cache, pinning, waiter separation & backpressure.
  const [prevF, half, ct, ae] = [globalThis.fetch, 32 << 20, 'https://t/', { name: 'AbortError' }];
  const [wc, bp, pre] = [0, 1, 2].map(() => new AbortController());
  let [fetches, wake, blkDone, prog] = [0, null, false, 0];
  globalThis.fetch = async (u) => {
    if (u.endsWith('w')) await new Promise((r) => (wake = r));
    return {
      ok: true,
      headers: new Headers(),
      arrayBuffer: async () => ((fetches += 1), new ArrayBuffer(/t\d|c$/.test(u) ? 1 : half)),
    };
  };
  const fb = (k) => acquireGlbBuffer(ct + k).then((l) => (l.release(), l.buffer));
  try {
    const [b1] = [await fb('a'), await fb('b')];
    assert.equal(await fb('a'), b1);
    (await fb('c'), await fb('a'), assert.equal(fetches, 3));
    (await fb('b'), assert.equal(fetches, 4));
    const preF = (pre.abort(), fetches);
    const o = { signal: pre.signal, onProgress: () => (prog += 1) };
    for (const k of ['a', 'n']) await assert.rejects(acquireGlbBuffer(ct + k, o), ae);
    assert.deepEqual([fetches, prog], [preF, 0]);
    const [pA, pB] = await Promise.all(['a', 'b'].map((k) => acquireGlbBuffer(ct + k)));
    const pBlk = acquireGlbBuffer(`${ct}c`).then((l) => ((blkDone = true), l));
    (bp.abort(), await assert.rejects(acquireGlbBuffer(`${ct}d`, { signal: bp.signal }), ae));
    (await new Promise((r) => setTimeout(r, 10)), assert.equal(blkDone, false));
    (pA.release(), (await pBlk).release(), pB.release(), assert.equal(blkDone, true));
    const [pw1, pw2] = [
      acquireGlbBuffer(`${ct}w`, { signal: wc.signal }),
      acquireGlbBuffer(`${ct}w`),
    ];
    (wc.abort(), await assert.rejects(pw1, ae), wake?.(), (await pw2).release());
    for (let i = 0; i <= 64; i += 1) await fb(`t${i}`);
    const before = fetches;
    (await fb('t0'), assert.equal(fetches, before + 1));
    // Schedules 1 (32 MiB) & 2 (64 entries), scoped A/A/B, coalescing, error, abort & oversized.
    const tick = () => new Promise((r) => setTimeout(r, 10));
    const [s1, h1, h64, q8, scS] = [[], [], [], [], []];
    const [scC, hcC] = [new AbortController(), new AbortController()];
    let f1 = 0;
    const okR = (b, h) => ({ ok: true, headers: new Headers(h), arrayBuffer: async () => b });
    const setF = (fn) => (globalThis.fetch = async (u) => ((f1 += 1), okR(fn(u))));
    setF(() => new ArrayBuffer(half));
    const [la, lb] = await Promise.all(['s1a', 's1b'].map((k) => acquireGlbBuffer(ct + k)));
    const pxyz = ['x', 'y', 'z'].map((k) =>
      acquireGlbBuffer(`${ct}s1${k}`).then((l) => (s1.push(k), h1.push(l), l)),
    );
    (await tick(), assert.deepEqual([f1, s1], [2, []]));
    (lb.release(), await tick());
    assert.deepEqual([f1, s1, new Set([la, ...h1].map((l) => l.buffer)).size], [3, ['x'], 2]);
    (la.release(), await tick(), assert.deepEqual([f1, s1], [4, ['x', 'y']]));
    (h1[0].release(), await tick(), assert.deepEqual([f1, s1], [5, ['x', 'y', 'z']]));
    ((await Promise.all(pxyz)).forEach((l) => l.release()), h1[0].release());
    (setF(() => new ArrayBuffer(1)), (f1 = 0));
    for (let i = 0; i < 64; i += 1) h64.push(await acquireGlbBuffer(`${ct}n${i}`));
    const pq8 = Array.from({ length: 8 }, (_, i) =>
      acquireGlbBuffer(`${ct}q${i}`).then((l) => (q8.push(l), l)),
    );
    (await tick(), assert.deepEqual([f1, q8.length], [64, 0]));
    for (let i = 0; i < 8; i += 1) {
      (h64[i].release(), h64[i].release(), await tick());
      assert.deepEqual([f1, q8.length, 64 - (i + 1) + q8.length], [65 + i, i + 1, 64]);
    }
    [...h64.slice(8), ...(await Promise.all(pq8))].forEach((l) => l.release());
    const mkSc = (v) => async () => {
      const b = new ArrayBuffer(half);
      return ((new Uint8Array(b)[0] = v), okR(b, { 'content-length': String(half) }));
    };
    const [scA, scB] = [mkSc(1), mkSc(2)];
    const pSc = [
      acquireGlbBuffer(`${ct}sh`, { fetchFn: scA }).then((l) => (scS.push(l), l)),
      acquireGlbBuffer(`${ct}sh`, { fetchFn: scA }).then((l) => (scS.push(l), l)),
      acquireGlbBuffer(`${ct}sh`, { fetchFn: scB }).then((l) => (scS.push(l), l)),
      acquireGlbBuffer(`${ct}sh`, { fetchFn: scB, signal: scC.signal }),
    ];
    (scC.abort(), await assert.rejects(pSc[3], ae), await tick(), assert.equal(scS.length, 2));
    (scS[0].release(), await tick(), assert.equal(scS.length, 3));
    const [lA1, lA2, lB] = await Promise.all(pSc.slice(0, 3));
    assert.ok(lA2.buffer !== lB.buffer && new Uint8Array(lA1.buffer)[0] === 1);
    (assert.equal(new Uint8Array(lB.buffer)[0], 2), lA2.release(), lB.release());
    let [fc, fail] = [0, true];
    globalThis.fetch = async (u) => {
      fc += 1;
      if (u.endsWith('err') && fail) return ((fail = false), { ok: false, status: 500 });
      return okR(new ArrayBuffer(u.endsWith('ov') ? 65 << 20 : 4));
    };
    await assert.rejects(acquireGlbBuffer(`${ct}err`), /500/u);
    const [eOk, c1, c2] = await Promise.allSettled([
      acquireGlbBuffer(`${ct}err`),
      acquireGlbBuffer(`${ct}co`, {
        onProgress: (p) => p === 1 && hcC.abort(),
        signal: hcC.signal,
      }),
      acquireGlbBuffer(`${ct}co`),
    ]);
    assert.ok(eOk.status === 'fulfilled' && c1.reason?.name === 'AbortError');
    (assert.ok(c2.status === 'fulfilled' && fc === 3), eOk.value.release(), c2.value.release());
    const pHold = await acquireGlbBuffer(`${ct}pin`);
    const pOv = acquireGlbBuffer(`${ct}ov`).then((l) => (l.release(), l.buffer.byteLength));
    (await tick(), pHold.release(), assert.equal(await pOv, 65 << 20));
    (await acquireGlbBuffer(`${ct}after`)).release();
  } finally {
    globalThis.fetch = prevF;
  }

  // 3. Real Chrome WebGL2: worldStream texture upload, terrain array & leaf uSunDir noon-to-sunset sync.
  const b64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const [pngB, glbB, mpMap] = [Buffer.from(b64, 'base64'), makeMinimalGlb(1, 'textures/t.png'), {}];
  const mpFiles = [
    invFile('textures/t.png', pngB, 'worlds/mp', mpMap),
    invFile('world.glb', glbB, 'worlds/mp', mpMap),
  ];
  const spFiles = [
    invFile('textures/t.png', pngB, 'worlds/sp'),
    invFile('world.glb', glbB, 'worlds/sp'),
  ];
  const srv = http.createServer((_, r) => r.writeHead(200).end('<!doctype html>'));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const runGpu = (src, arg) =>
    getSharedChrome().withPage(async (p) => {
      const bundle = {
        stdin: { contents: `${src}\nglobalThis.__r=run;`, loader: 'ts', resolveDir: repoRoot },
        bundle: true,
        write: false,
        format: 'iife',
        platform: 'browser',
        loader: { '.glsl': 'text' },
      };
      await p.navigate(`http://127.0.0.1:${srv.address().port}/`);
      return (
        await p.evaluate(buildSync(bundle).outputFiles[0].text),
        p.evaluate(`globalThis.__r(${JSON.stringify(arg)})`)
      );
    });
  const gpu = await runGpu(
    `
    import * as THREE from 'three';
    import { readWorldManifest } from './packages/library/sdk/spec/worldManifest';
    import { createAshfoxRuntime, openWorldDelivery } from './packages/library/sdk/three/adapters/v185';
    import { WORLD_DELIVERY_FORMAT, WORLD_DELIVERY_VERSION, worldDeliveryGenerationPayload } from './packages/library/sdk/spec/worldDelivery';
    import { createTemplateCache, releaseSharedTextures } from './packages/library/sdk/three/core/assets';
    import { loadGlbFromCache } from './packages/render-core/src/glbCache';
    export async function run(payload: { fixture: any; mpFiles: any[]; spFiles: any[]; mpMap: Record<string, string>; b64: string; glb64: string }) {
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
          let cUrl = 0, rUrl = 0, dec = 0;
          const [origC, origR, origDec] = [URL.createObjectURL, URL.revokeObjectURL, globalThis.createImageBitmap];
          [URL.createObjectURL, URL.revokeObjectURL] = [(b) => ((cUrl += 1), origC.call(URL, b)), (u) => ((rUrl += 1), origR.call(URL, u))];
          if (origDec) globalThis.createImageBitmap = (...a: Parameters<typeof createImageBitmap>) => ((dec += 1), origDec(...a));
          try {
            const getMap = (g: any) => { let m: THREE.Texture | null = null; g.scene.traverse((n: any) => { if (n.material?.map) m = n.material.map; }); return m; };
            for (const mode of [{ id: 'mp', layout: 'hosted', files: payload.mpFiles, map: payload.mpMap }, { id: 'sp', layout: 'portable', files: payload.spFiles, map: { '/media/catalog/worlds/sp/textures/t.png': payload.b64, '/media/catalog/worlds/sp/world.glb': payload.glb64 } }]) {
              const seen: string[] = [], o = 'https://t.local/media/catalog/worlds/' + mode.id + '/';
              let tamper = mode.id === 'sp';
              const sorted = [...mode.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
              const genBuf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(worldDeliveryGenerationPayload(mode.id, mode.layout, sorted)));
              const gen = [...new Uint8Array(genBuf)].map((x) => x.toString(16).padStart(2, '0')).join('');
              const fetchFn = async (u: RequestInfo | URL) => { const p = new URL(String(u), o).pathname; seen.push(p); if (p.endsWith('/delivery.json')) return new Response(JSON.stringify({ format: WORLD_DELIVERY_FORMAT, version: WORLD_DELIVERY_VERSION, layout: mode.layout, id: mode.id, generation: gen, files: sorted })); if (!mode.map[p]) return new Response(null, { status: 404 }); const raw = Uint8Array.from(atob(mode.map[p]), (c) => c.charCodeAt(0)); if (tamper && p.endsWith('/t.png')) { tamper = false; raw[0] ^= 0xff; } return new Response(raw); };
              const dlv = await openWorldDelivery(o + 'delivery.json?v=dddddddddddd', { fetchFn, loadGlbImpl: loadGlbFromCache });
              if (mode.id === 'sp') { const [c0, d0] = [cUrl, dec]; ok(await dlv.loadGlb(o + 'world.glb').then(() => false, (e) => /Digest mismatch/u.test(String(e))), 'single digest reject'); eq(cUrl, c0, 'no blob on bad single'); eq(dec, d0, 'no decode on bad single'); eq(seen.filter((p) => p.endsWith('/t.png')).length, 1, 'no raw fallback'); }
              const cBase = cUrl, g1 = await dlv.loadGlb(o + 'world.glb'), map1 = getMap(g1), coldC = cUrl, g2 = await dlv.loadGlb(o + 'world.glb');
              ok(map1 && cUrl > cBase && cUrl === rUrl && (mode.id !== 'mp' || (!seen.includes('/media/catalog/worlds/mp/world.glb') && !seen.includes('/media/catalog/worlds/mp/textures/t.png'))), mode.id + ' glb cold lease');
              if (mode.id === 'sp') renderer.render(new THREE.Scene().add(g1.scene), new THREE.PerspectiveCamera());
              ok(getMap(g2) === map1 && cUrl === coldC && cUrl === rUrl, mode.id + ' glb skips live shared'); releaseSharedTextures(g1.scene); releaseSharedTextures(g2.scene);
              const g3 = await dlv.loadGlb(o + 'world.glb'); ok(cUrl > coldC && cUrl === rUrl, mode.id + ' glb reacquires after dispose'); releaseSharedTextures(g3.scene); dlv.dispose();
            }
          } finally { [URL.createObjectURL, URL.revokeObjectURL] = [origC, origR]; if (origDec) globalThis.createImageBitmap = origDec; }
        }
        {
          const mk = (t: THREE.Texture, f = 3, d: number[] = []) => { const g = new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(new Float32Array(f), 3)), m = new THREE.MeshBasicMaterial({ map: t }); return ([g, m].forEach((r) => r.addEventListener('dispose', () => d.push(1))), { scene: new THREE.Group().add(new THREE.Mesh(g, m)), animations: [] }); };
          const [st, dA, dB, ms] = [new THREE.DataTexture(new Uint8Array(64), 4, 4), [] as number[], [] as number[], () => new Promise((r) => setTimeout(r, 5))];
          const tb = createTemplateCache({ loadAsync: async (u) => (u === 'f' ? Promise.reject(new Error('x')) : mk(u === 'big' ? new THREE.DataTexture(new Uint8Array(120), 1, 1) : st, u === 'c' ? 6 : 3, u === 'a' ? dA : u === 'b' ? dB : [])) }, { maxBytes: 100, maxEntries: 10 });
          const [ta, tbb] = [await tb.acquire('a'), await tb.acquire('b')]; eq(tb.stats().heldBytes, 88, 'dedup'); tb.invalidate('b'); tb.release(ta); const tc = await tb.acquire('c');
          ok(tb.stats().evictions >= 1 && dA.length === 2 && !dB.length && tb.stats().heldBytes === 100, 'byte LRU'); tb.release(tbb); tb.release(tc); tb.invalidate();
          const big = await tb.acquire('big'); eq(tb.size(), 0, 'oversized'); eq(tb.stats().heldBytes, 132, 'held'); tb.release(big); ok((await tb.acquire('f').then(() => false, () => true)) && tb.stats().heldBytes === 0, 'fail');
          const tn = createTemplateCache({ loadAsync: async () => mk(new THREE.DataTexture(new Uint8Array(8), 1, 1)) }, { maxBytes: 1024, maxEntries: 2 });
          const [n1, n2] = [await tn.acquire('1'), await tn.acquire('2')]; const p3 = tn.acquire('3'); await ms(); eq(tn.stats().pinnedWaits, 1, 'wait'); tn.release(n1);
          const [n3, p4] = [await p3, tn.acquire('4')]; await ms(); tn.dispose(); ok(await p4.then(() => false, () => true), 'dispose'); tn.release(n2); tn.release(n3); tb.dispose(); eq(tn.stats().heldBytes, 0, 'zero');
        }
        return { ok: true, glErr: renderer.getContext().getError() };
      } finally { renderer.dispose(); renderer.forceContextLoss(); }
    }
    `,
    { fixture: WORLD_WIRE_FIXTURE, mpFiles, spFiles, mpMap, b64, glb64: glbB.toString('base64') },
  ).finally(() => srv.close());
  assert.equal(gpu.ok, true);
  assert.equal(gpu.glErr, 0);
  console.log('viewerWorld: compile, LRU & WebGL2 streaming/sun verified');
} finally {
  await closeSharedChrome();
}

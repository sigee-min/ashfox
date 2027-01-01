import { build } from 'esbuild';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
require('../tests/tsRegister.js');
const { sdkShaders } = require('../shared/sdkLibrary.js');
const { acquireGlbBuffer } = require('../../packages/render-core/src/glbBuffers.ts');
const sharedChrome = globalThis.__ashfoxSiteChrome;
const {
  getSharedChrome,
  closeSharedChrome,
} = require('../../packages/engine-core/tests/support/chromeHarness.ts');

try {
  // 1. 64MB byte + count LRU GLB buffer cache, pinning, waiter separation & backpressure.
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

  // 2. Real Chrome: the byte bounds of the template cache.
  const srv = http.createServer((_, r) => r.writeHead(200).end('<!doctype html>'));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const runGpu = (src) =>
    (sharedChrome ?? getSharedChrome()).withPage(async (p) => {
      const bundle = {
        stdin: { contents: `${src}\nglobalThis.__r=run;`, loader: 'ts', resolveDir: repoRoot },
        bundle: true,
        write: false,
        format: 'iife',
        platform: 'browser',
        plugins: [sdkShaders],
      };
      await p.navigate(`http://127.0.0.1:${srv.address().port}/`);
      return (
        await p.evaluate((await build(bundle)).outputFiles[0].text),
        p.evaluate('globalThis.__r()')
      );
    });
  const gpu = await runGpu(
    `
    import * as THREE from 'three';
    import { createTemplateCache } from './packages/library/sdk/three/core/assets';
    export async function run() {
      const eq = (a: unknown, b: unknown, m: string) => { if (a !== b) throw new Error(m + ': ' + a + ' !== ' + b); };
      const ok = (c: unknown, m: string) => { if (!c) throw new Error(m); };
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
      return { ok: true };
    }
    `,
  ).finally(() => srv.close());
  assert.equal(gpu.ok, true);
  console.log('viewerWorld: GLB buffer and template cache bounds verified');
} finally {
  if (!sharedChrome) await closeSharedChrome();
}

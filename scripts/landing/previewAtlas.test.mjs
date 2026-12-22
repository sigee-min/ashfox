import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { unzipSync } from 'fflate';

const r = createRequire(import.meta.url);
r('../tests/tsRegister.js');
const [pa, wd] = [r('./build/previewAtlas'), r('./worldDelivery')];
const { encodeWorldPreviewAtlas: enc } = r('./build/atlasTool.js');
const pva = r('../../packages/library/sdk/three/adapters/v185/previewAtlas.ts');
const [pre, root] = ['/media/catalog/', '/media/catalog/worlds/w/'];
const b64 = (s) => Buffer.from(s, 'base64');
const ref = (p, d, b = root, s = pa.sha256Hex(d)) =>
  Object.assign({ path: p, size: d.length, sha256: s, url: `${b}${p}?v=${s.slice(0, 12)}` });
const g = b64(
  'Z2xURgIAAAC0AQAAkAEAAEpTT057ImFzc2V0Ijp7InZlcnNpb24iOiIyLjAifSwibWVzaGVzIjpbeyJwcmltaXRpdmVzIjpbeyJhdHRyaWJ1dGVzIjp7IlRFWENPT1JEXzEiOjB9LCJtYXRlcmlhbCI6MH1dfV0sIm1hdGVyaWFscyI6W3siZXh0cmFzIjp7ImFzaGZveFRlcnJhaW5BcnJheSI6eyJjb2xzIjoyLCJyb3dzIjoyLCJ0aWxlUHgiOjgsImxheWVyQ291bnQiOjQsImxheWVycyI6W3siYm9yZGVyTGF5ZXIiOjN9LHsiYm9yZGVyTGF5ZXIiOi0xfSx7ImJvcmRlckxheWVyIjotMX0seyJib3JkZXJMYXllciI6LTF9XX19fV0sImFjY2Vzc29ycyI6W3siYnVmZmVyVmlldyI6MCwiY29tcG9uZW50VHlwZSI6NTEyNiwiY291bnQiOjEsInR5cGUiOiJWRUMyIn1dLCJidWZmZXJWaWV3cyI6W3siYnVmZmVyIjowLCJieXRlTGVuZ3RoIjo4fV19CAAAAEJJTgAAAAAAAAAAAA==',
);
const p = b64(
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAAAAAAAAADIElEQVR4nA3MBWOIARSG0atNd+empqe7TTNsuobp7vaw6diY3tR0zHQ3s7Hp7u7u9vrODzhmhsVLgCVMgrmkxJKlQykzozQ5UHo3lKkAyloE5SiBcpdFeSqh/NVRQU9UpAGy4l5YSR+sTBusfEesUldUtSeq0Q/VHozqjkANxqLGE1HTKch7Jmo5B7VZgNqHOEGnFViXNVi3jVjPCKzPTtR/Hxp0GA09gUZEo9Fn0bhLaMJ1FHAHTXmIpj9Ds147QdAHLPgrtuAXtlhYaHy03AWFpUBr0qL1mdCm7GiLK9qWH+0sjPZ4oP1l0KGKTnC0GnaiNnaqPna6CRbrjc63Rpc6oKtd0I0e6HZfdG8QejgcPRmDnk9AryajtzOc4EMQ9nk+9m0J9nM59mc10gYUdwtKsAMl3ouSHkIpjqPUUShdLMp4EWW5hrLfdoJcDzC3p1i+V5j7e6zwF1TsJyrxD5WOh8olRhWToyppUPWMqFY2VCc3qp8PNSrkBF7FsealsRYVsNZVsXa1UMd6qHNj5Ncc9WiFerdH/Tqjgd3RkD5o+EA0ahgaO9oJAPOfhE2ejk0LxGbOQ4GL0dxlaP4qtGg9CglHy7ajlXvQ6oNo3TG08RQKj3GCrRewHVex3bewffexg0/QkZfo+DsU+RlF/0Axf9G5uOhiInQlGbqeGt3KgO5mdYIHubDHebFnBbGXxbA3pdD78uhTFfS1JvpRF/1uhP41Q3FaovjtUCJflKQbSt7bCVINwNIOxTKMwjKPx7IFoJzTkOtslDcYFViECi1FRcOQxzpUajMquw1V2I0qH3CCakexmpGY5xms3nms4RXU5CZqdg/5PEatXqC2b1GHT8j3O+r6B3WPg3olRH2TOsGAVNjg9NiwLNjInNiYPGi8O5pYFE0qiaaWQzMqo9k10Jw6aF5DtLApWtICLW3rBCs6Yav8sLW9sA39sc1DUMRItH0c2uWP9k5FB2ahw3PRsYXoZCiKWonOrEVnNznBha3Y5V3Ytf3YzSPYnZPo/mn06Bx6ehm9uIFe30XvHqGPz9GXN+j7R/TrG/r7G/0HLgU+XwAAAAAAAAAASUVORAAAAAA=',
);
const tx = pa.PREVIEW_SLOTS.map((s) => [s.pngRel, p]);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-'));
const idx = pa.buildReachableLayerIndex([['c.glb', g]]);
assert.deepEqual([idx.sourceLayers, idx.remap, idx.isIdentity], [[0, 3], [0, -1, -1, 1], false]);
for (const [k, v] of [['c.glb', g], ...tx])
  fs.rmSync(`${tmp}/s/${k}`, { force: true }) ??
    (fs.mkdirSync(path.dirname(`${tmp}/s/${k}`), { recursive: true }),
    fs.writeFileSync(`${tmp}/s/${k}`, v));
const [a, b] = await Promise.all([1, 2].map((n) => enc(`${tmp}/s`, tmp + n)));
const [d, db] = [a.descriptor, Buffer.from(JSON.stringify(a.descriptor))];
assert.deepEqual([d.generation, d.arrays], [b.descriptor.generation, b.descriptor.arrays]);
const [files, arrays, tr] = [[['c.glb', g], ...tx].sort().map(([k, v]) => ref(k, v)), {}, {}];
for (const s of pa.PREVIEW_SLOTS)
  arrays[s.id] = ref(s.ktxRel, fs.readFileSync(`${tmp}1/${s.ktxRel}`));
for (const k of ['js', 'wasm']) tr[k] = ref(`basis/basis_transcoder.${k}`, Buffer.from(k), pre);
const pv = { ...d, descriptor: ref('preview-atlas.json', db), arrays, transcoder: tr };
const inv = { schemaVersion: 1, id: 'w', baseDir: 'worlds/w', files, preview: pv };
wd.validateWorldDelivery(inv, 'w');
const chk = (k, v, re) => {
  const x = structuredClone(inv);
  (k === 'sha256' || k === 'path' ? x.preview.arrays.base : x.preview)[k] = v;
  assert.throws(() => wd.validateWorldDelivery(x, 'w'), re);
};
(chk('remap', [0, 0, -1, -1], /Duplicate/), chk('remap', [0, -1, -1, -1], /incomplete/));
(chk('basisFormat', 'ETC1S', /basisFormat/), chk('sha256', 'x', /sha256/));
chk('path', '../x', /Unsafe/);
assert.throws(() => pa.validatePreviewAtlasDescriptor(d, '0'.repeat(16)), /generation/);
const map = new Map([[`${root}c.glb`, g], ...tx.map(([k, v]) => [root + k, v])]);
map.set(`${root}delivery.json`, Buffer.from(JSON.stringify(inv)));
const u = `https://t.local${root}delivery.json`;
const fetchFn = async (x) => new Response(map.get(new URL(x, u).pathname));
const zb = await (await wd.assembleWorldZip(u, { fetchFn })).blob.arrayBuffer();
const ks = Object.keys(unzipSync(new Uint8Array(zb)));
assert.ok(ks.includes('worlds/w/chunks/textures/terrain_base.png') && !ks.join().includes('.ktx2'));
const del = await wd.openWorldDelivery(u, { fetchFn });
assert.match(del.resolveBlobUrl(`https://t.local${root}${tx[0][0]}`), /^data:image\/png;base64,/);
let [disp, term, calls, reply] = [0, 0, 0, () => ({ type: 'error', message: 'corrupt' })];
const [oW, oC, oR] = [globalThis.Worker, URL.createObjectURL, URL.revokeObjectURL];
Object.assign(URL, { createObjectURL: () => 'blob:t', revokeObjectURL: () => {} });
globalThis.Worker = function () {
  const [ls, f] = [new Set(), (m) => (k, fn) => k === 'message' && ls[m](fn)];
  const post = (ev) => queueMicrotask(() => [...ls].forEach((fn) => fn({ data: reply(ev) })));
  [this.addEventListener, this.removeEventListener] = [f('add'), f('delete')];
  [this.postMessage, this.terminate] = [post, () => term++];
};
const [f, n, T, oT, lT] = [() => (calls++, Promise.resolve(db)), () => {}, 0x8c1d, {}, {}];
const src = { ...del.previewAtlasSource, fetchVerifiedBytes: f };
const mk = (e, pv, ds, b) => {
  const c = { pixelStorei: n, texStorage3D: n, texSubImage3D: n, texParameteri: n };
  [c.TEXTURE_BINDING_2D_ARRAY, c.isContextLost] = [T, () => false];
  c.getExtension = (k) => (b.push(k), k === e ? {} : null);
  c.getParameter = (k) => (k === T ? pv : 1);
  [c.createTexture, c.deleteTexture] = [() => ({}), (t) => ds.add(t)];
  c.bindTexture = (_g, t) => (assert.ok(!ds.has(t), '1282'), b.push(t));
  return { getContext: () => c, properties: { get: () => ({ __webglTexture: oT }) } };
};
for (const e of ['astc', 'bptc', 'etc', 's3tc']) {
  const ext = `${e === 'bptc' ? 'EXT_texture_compression' : 'WEBGL_compressed_texture'}_${e}`;
  const [pr, s] = [[], pva.acquirePreviewAtlasSession(src)];
  const gl = mk(ext, null, new Set(), pr);
  await assert.rejects(() => s.ensureUploaded(gl), /corrupt/);
  (s.invalidateRenderer(gl), await assert.rejects(() => s.ensureUploaded(gl), /corrupt/));
  (assert.ok(pr.includes(ext) && term >= 2 && calls >= 2), s.dispose());
}
const [w, layers, mipLevels, data] = [d.tilePx, d.layerCount, d.mipLevels, new Uint8Array(64)];
const ok = { type: 'result', width: w, height: w, layers, mipLevels, totalBytes: 64 };
const mips = [{ level: 0, width: w, height: w, layerByteLength: 16, data }];
reply = (m) => (m.type === 'init' ? { type: 'ready' } : { ...ok, mips, id: m.id, transcodeMs: 0 });
for (const pv of [oT, lT]) {
  const [ds, bd, s] = [new Set(), [], pva.acquirePreviewAtlasSession(src)];
  (await s.ensureUploaded(mk('', pv, ds, bd)), assert.equal(bd.at(-1), pv === oT ? null : lT));
  (assert.ok(ds.has(oT)), s.dispose());
}
[globalThis.Worker, URL.createObjectURL, URL.revokeObjectURL] = [oW, oC, oR];
(del.previewAtlasSource.registerController({ dispose: () => disp++ }), del.dispose());
(assert.equal(disp, 1), [tmp, tmp + 1, tmp + 2].map((x) => fs.rmSync(x, { recursive: true })));

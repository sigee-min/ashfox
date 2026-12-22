import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { unzipSync } from 'fflate';

const r = createRequire(import.meta.url);
r('../tests/tsRegister.js');
const pa = r('./build/previewAtlas');
const { encodeWorldPreviewAtlas: enc } = r('./build/atlasTool.js');
const wd = r('./worldDelivery');
const pva = r('../../packages/library/sdk/three/adapters/v185/previewAtlas.ts');
const [pre, root] = ['/media/catalog/', '/media/catalog/worlds/w/'];
const ref = (p, d, b = root, sha256 = pa.sha256Hex(d)) =>
  Object.assign({ path: p, size: d.length, sha256, url: `${b}${p}?v=${sha256.slice(0, 12)}` });
const b64 = (s) => Buffer.from(s, 'base64');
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
  (fs.mkdirSync(path.dirname(`${tmp}/s/${k}`), { recursive: true }),
    fs.writeFileSync(`${tmp}/s/${k}`, v));
const [a, b] = await Promise.all([1, 2].map((n) => enc(`${tmp}/s`, tmp + n)));
const d = a.descriptor;
const db = Buffer.from(JSON.stringify(d));
assert.deepEqual([d.generation, d.arrays], [b.descriptor.generation, b.descriptor.arrays]);
const files = [['c.glb', g], ...tx].sort().map(([k, v]) => ref(k, v));
const [arrays, tr] = [{}, {}];
for (const s of pa.PREVIEW_SLOTS)
  arrays[s.id] = ref(s.ktxRel, fs.readFileSync(`${tmp}1/${s.ktxRel}`));
for (const k of ['js', 'wasm']) tr[k] = ref(`basis/basis_transcoder.${k}`, Buffer.from(k), pre);
const pv = { ...d, descriptor: ref('preview-atlas.json', db), arrays, transcoder: tr };
const inv = { schemaVersion: 1, id: 'w', baseDir: 'worlds/w', files, preview: pv };
wd.validateWorldDelivery(inv, 'w');
for (const [k, v, re] of [
  ['remap', [0, 0, -1, -1], /Duplicate/],
  ['remap', [0, -1, -1, -1], /incomplete/],
  ['basisFormat', 'ETC1S', /basisFormat/],
  ['sha256', 'x', /sha256/],
  ['path', '../x', /Unsafe/],
]) {
  const bad = structuredClone(inv);
  (k === 'sha256' || k === 'path' ? bad.preview.arrays.base : bad.preview)[k] = v;
  assert.throws(() => wd.validateWorldDelivery(bad, 'w'), re);
}
assert.throws(() => pa.validatePreviewAtlasDescriptor(d, '0'.repeat(16)), /generation/);
const map = new Map([
  [`${root}delivery.json`, Buffer.from(JSON.stringify(inv))],
  [`${root}c.glb`, g],
  ...tx.map(([k, v]) => [root + k, v]),
]);
const u = `https://t.local${root}delivery.json`;
const fetchFn = async (x) => new Response(map.get(new URL(x, u).pathname));
const zb = await (await wd.assembleWorldZip(u, { fetchFn })).blob.arrayBuffer();
const ks = Object.keys(unzipSync(new Uint8Array(zb)));
assert.ok(ks.includes('worlds/w/chunks/textures/terrain_base.png') && !ks.join().includes('.ktx2'));
const del = await wd.openWorldDelivery(u, { fetchFn });
assert.match(del.resolveBlobUrl(`https://t.local${root}${tx[0][0]}`), /^data:image\/png;base64,/);
let [disp, term, calls, msg] = [0, 0, 0, null];
const [oW, oC, oR] = [globalThis.Worker, URL.createObjectURL, URL.revokeObjectURL];
Object.assign(URL, { createObjectURL: () => 'blob:t', revokeObjectURL: () => {} });
const post = () => queueMicrotask(() => msg?.({ data: { type: 'error', message: 'corrupt' } }));
globalThis.Worker = function () {
  const w = { addEventListener: (k, f) => k === 'message' && (msg = f), removeEventListener() {} };
  return Object.assign(w, { postMessage: post, terminate: () => term++ });
};
const f = () => (calls++, Promise.resolve(db));
const src = { ...del.previewAtlasSource, fetchVerifiedBytes: f };
for (const e of ['astc', 'bptc', 'etc', 's3tc']) {
  const [pr, s, ext] = [
    [],
    pva.acquirePreviewAtlasSession(src),
    e === 'bptc' ? `EXT_texture_compression_${e}` : `WEBGL_compressed_texture_${e}`,
  ];
  const ctx = {
    isContextLost: () => false,
    getParameter: () => 1,
    getExtension: (n) => (pr.push(n), n === ext ? {} : null),
  };
  const gl = { getContext: () => ctx };
  await assert.rejects(() => s.ensureUploaded(gl), /corrupt/);
  (s.invalidateRenderer(gl), await assert.rejects(() => s.ensureUploaded(gl), /corrupt/));
  (assert.ok(pr.includes(ext) && term >= 2 && calls >= 2), s.dispose());
}
Object.assign(globalThis, { Worker: oW });
Object.assign(URL, { createObjectURL: oC, revokeObjectURL: oR });
del.previewAtlasSource.registerController({ dispose: () => disp++ });
del.dispose();
assert.equal(disp, 1);
[tmp, tmp + 1, tmp + 2].forEach((x) => fs.rmSync(x, { recursive: true, force: true }));

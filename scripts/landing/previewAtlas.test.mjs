import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { unzipSync } from 'fflate';

const require = createRequire(import.meta.url);
require('../tests/tsRegister.js');
const {
  buildReachableLayerIndex,
  validatePreviewAtlasDescriptor,
} = require('./build/previewAtlas');
const { encodeWorldPreviewAtlas } = require('./build/atlasTool.js');
const { assembleWorldZip, openWorldDelivery, validateWorldDelivery } = require('./worldDelivery');
const {
  acquirePreviewAtlasSession,
} = require('../../packages/library/sdk/three/adapters/v185/previewAtlas.ts');
const sha = (b) => createHash('sha256').update(b).digest('hex');
const png = (w, h, fn) => {
  const raw = Buffer.alloc(h * (1 + w * 4));
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) raw.set(fn(x, y), y * (1 + w * 4) + 1 + x * 4);
  const ck = (t, d) => {
    const c = Buffer.alloc(4);
    c.writeUInt32BE(d.length);
    return Buffer.concat([c, Buffer.from(t), d, Buffer.alloc(4)]);
  };
  const ih = Buffer.alloc(13);
  ih.writeUInt32BE(w, 0);
  ih.writeUInt32BE(h, 4);
  ih.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    ck('IHDR', ih),
    ck('IDAT', zlib.deflateSync(raw)),
    ck('IEND', Buffer.alloc(0)),
  ]);
};
const makeGlb = () => {
  const bin = Buffer.from(new Float32Array([0, 0]).buffer);
  const meta = {
    cols: 2,
    rows: 2,
    tilePx: 8,
    layerCount: 4,
    layers: [3, -1, -1, -1].map((b) => ({ borderLayer: b })),
    emissiveLayers: [],
  };
  const j = Buffer.from(
    JSON.stringify({
      asset: { version: '2.0' },
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { TEXCOORD_1: 0 }, material: 0 }] }],
      materials: [{ name: 'world_voxel_terrain_pbr', extras: { ashfoxTerrainArray: meta } }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 1, type: 'VEC2' }],
      buffers: [{ byteLength: bin.length }],
      bufferViews: [{ buffer: 0, byteLength: bin.length }],
    }),
  );
  const json = Buffer.concat([j, Buffer.alloc((4 - (j.length % 4)) % 4, 0x20)]);
  const h = Buffer.alloc(20);
  h.write('glTF', 0);
  h.writeUInt32LE(2, 4);
  h.writeUInt32LE(28 + json.length + bin.length, 8);
  h.writeUInt32LE(json.length, 12);
  h.writeUInt32LE(0x4e4f534a, 16);
  const bh = Buffer.alloc(8);
  bh.writeUInt32LE(bin.length, 0);
  bh.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([h, json, bh, bin]);
};

// Device capability probing runs before any KTX2 fetch.
for (const ext of [
  'WEBGL_compressed_texture_astc',
  'EXT_texture_compression_bptc',
  'WEBGL_compressed_texture_etc',
  'WEBGL_compressed_texture_s3tc',
]) {
  const probed = [];
  const s = acquirePreviewAtlasSession({
    generation: '0123456789abcdef',
    tilePx: 8,
    layerCount: 1,
    mipLevels: 4,
    sourceCols: 1,
    sourceRows: 1,
    sourceLayerCount: 1,
    basisFormat: 'UASTC',
    remap: [0],
    isIdentity: true,
    descriptor: { path: 'd', size: 1, sha256: '0'.repeat(64), url: '/d' },
    arrays: {},
    transcoder: {},
    fetchVerifiedBytes: () => Promise.reject(new Error('stop')),
    registerController: () => () => {},
  });
  await assert.rejects(
    () =>
      s.ensureUploaded({
        getContext: () => ({
          isContextLost: () => false,
          getExtension: (n) => (probed.push(n), n === ext ? {} : null),
          getParameter: () => 1,
        }),
      }),
    /stop/,
  );
  assert.ok(probed.includes(ext));
  s.dispose();
}

// Reachable layer compaction, reproducible encode, rejection, zero-fetch PNG placeholder, ZIP identity, and disposal.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-pv-test-'));
try {
  const glb = makeGlb(),
    idx = buildReachableLayerIndex([['chunks/c_0_0.glb', glb]]);
  assert.deepEqual([idx.sourceLayers, idx.remap, idx.isIdentity], [[0, 3], [0, -1, -1, 1], false]);
  const put = (r, b) => (
    fs.mkdirSync(path.dirname(path.join(tmp, 'src', r)), { recursive: true }),
    fs.writeFileSync(path.join(tmp, 'src', r), b)
  );
  const pngs = {
    'chunks/textures/terrain_base.png': png(16, 16, (x, y) => [
      x * 16,
      y * 16,
      128,
      x < 4 ? 0 : 255,
    ]),
    'chunks/textures/terrain_mr.png': png(16, 16, (x, y) => [200, 140, 0, (x * 13 + y * 7) & 255]),
    'chunks/textures/terrain_normal.png': png(16, 16, () => [128, 128, 255, 180]),
  };
  put('chunks/c_0_0.glb', glb);
  for (const [k, v] of Object.entries(pngs)) put(k, v);
  const prof = {
    codec: 'uastc',
    basisFormat: 'UASTC',
    uastcLevel: 0,
    rdoScalar: 0,
    zstdLevel: 3,
    batchSize: 2,
  };
  const [a, b] = [
    await encodeWorldPreviewAtlas(path.join(tmp, 'src'), path.join(tmp, 'o1'), prof),
    await encodeWorldPreviewAtlas(path.join(tmp, 'src'), path.join(tmp, 'o2'), prof),
  ];
  assert.deepEqual(
    [
      a.descriptor.generation,
      a.descriptor.arrays.base.sha256,
      a.descriptor.arrays.mr.sha256,
      a.descriptor.arrays.normal.sha256,
    ],
    [
      b.descriptor.generation,
      b.descriptor.arrays.base.sha256,
      b.descriptor.arrays.mr.sha256,
      b.descriptor.arrays.normal.sha256,
    ],
  );
  assert.throws(
    () => validatePreviewAtlasDescriptor(a.descriptor, '0000000000000000'),
    /generation mismatch/,
  );
  assert.throws(
    () => validatePreviewAtlasDescriptor({ ...a.descriptor, remap: [0, 0, -1, -1] }),
    /Duplicate/,
  );
  const base = 'https://t.local',
    ref = (p, d, pre = '/media/catalog/worlds/w/') => ({
      path: p,
      size: d.length,
      sha256: sha(d),
      url: `${pre}${p}?v=${sha(d).slice(0, 12)}`,
    });
  const files = [['chunks/c_0_0.glb', glb], ...Object.entries(pngs)]
    .sort(([x], [y]) => (x < y ? -1 : 1))
    .map(([p, d]) => ref(p, d));
  const inv = validateWorldDelivery(
    {
      schemaVersion: 1,
      id: 'w',
      baseDir: 'worlds/w',
      files,
      preview: {
        schemaVersion: 1,
        generation: a.descriptor.generation,
        codec: 'uastc',
        basisFormat: 'UASTC',
        tilePx: 8,
        layerCount: 2,
        mipLevels: 4,
        sourceCols: 2,
        sourceRows: 2,
        sourceLayerCount: 4,
        remap: a.descriptor.remap,
        isIdentity: false,
        sourcePngs: a.descriptor.sourcePngs,
        descriptor: ref('preview-atlas.json', Buffer.from(JSON.stringify(a.descriptor))),
        arrays: Object.fromEntries(
          Object.entries(a.descriptor.arrays).map(([k, v]) => [
            k,
            { ...v, url: `/media/catalog/worlds/w/${v.path}?v=${v.sha256.slice(0, 12)}` },
          ]),
        ),
        transcoder: {
          js: ref('basis/basis_transcoder.js', Buffer.from('//'), '/media/catalog/'),
          wasm: ref('basis/basis_transcoder.wasm', Buffer.from('w'), '/media/catalog/'),
        },
      },
    },
    'w',
  );
  assert.throws(
    () =>
      validateWorldDelivery({
        ...inv,
        preview: {
          ...inv.preview,
          arrays: {
            ...inv.preview.arrays,
            base: { ...inv.preview.arrays.base, path: '../x.ktx2' },
          },
        },
      }),
    /Unsafe/,
  );
  const map = new Map([
    ['/media/catalog/worlds/w/delivery.json', Buffer.from(JSON.stringify(inv))],
    ['/media/catalog/worlds/w/chunks/c_0_0.glb', glb],
    ...Object.entries(pngs).map(([k, v]) => [`/media/catalog/worlds/w/${k}`, v]),
  ]);
  const fetchFn = async (u) => new Response(map.get(new URL(u, base).pathname));
  const zipKeys = Object.keys(
    unzipSync(
      new Uint8Array(
        await (
          await assembleWorldZip(`${base}/media/catalog/worlds/w/delivery.json`, { fetchFn })
        ).blob.arrayBuffer(),
      ),
    ),
  );
  assert.ok(
    zipKeys.includes('worlds/w/chunks/textures/terrain_base.png') &&
      !zipKeys.some((k) => k.endsWith('.ktx2')),
  );
  const del = await openWorldDelivery(`${base}/media/catalog/worlds/w/delivery.json`, { fetchFn });
  assert.ok(
    del
      .resolveBlobUrl(`${base}/media/catalog/worlds/w/chunks/textures/terrain_base.png`)
      .startsWith('data:image/png;base64,'),
  );
  let disposed = 0;
  del.previewAtlasSource.registerController({ dispose: () => (disposed += 1) });
  del.dispose();
  assert.equal(disposed, 1);
  console.log('preview atlas contract ok');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

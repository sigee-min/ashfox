'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const PREVIEW_ATLAS_FILE = 'preview-atlas.json';
const PREVIEW_ATLAS_SCHEMA_VERSION = 1;
const PREVIEW_ENCODER_ID = 'ktx2-encoder@0.6.0';
const PREVIEW_MAX_FILE_BYTES = 16 * 1024 * 1024;
const PREVIEW_BASIS_DIR = 'basis';
const PREVIEW_SLOTS = Object.freeze([
  Object.freeze({
    id: 'base',
    pngRel: 'chunks/textures/terrain_base.png',
    ktxRel: 'chunks/textures/terrain_base.ktx2',
    srgb: true,
    hasAlpha: true,
    normalRenorm: false,
  }),
  Object.freeze({
    id: 'mr',
    pngRel: 'chunks/textures/terrain_mr.png',
    ktxRel: 'chunks/textures/terrain_mr.ktx2',
    srgb: false,
    hasAlpha: true,
    normalRenorm: false,
  }),
  Object.freeze({
    id: 'normal',
    pngRel: 'chunks/textures/terrain_normal.png',
    ktxRel: 'chunks/textures/terrain_normal.ktx2',
    srgb: false,
    hasAlpha: true,
    normalRenorm: true,
  }),
]);
const CANONICAL_UASTC_PROFILE = Object.freeze({
  codec: 'uastc',
  basisFormat: 'UASTC',
  uastcLevel: 1,
  rdoScalar: 1.0,
  zstdLevel: 19,
  batchSize: 16,
});

const sha256Hex = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

const paethPredictor = (a, b, c) => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

const decodePngRgba = (bytes) => {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buf.byteLength < 33 || buf.readUInt32BE(0) !== 0x89504e47) {
    throw new Error('Invalid PNG signature');
  }
  let off = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idat = [];
  while (off + 8 <= buf.byteLength) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    if (off + 12 + len > buf.byteLength) throw new Error('Truncated PNG chunk');
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  if (!width || !height || bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) {
    throw new Error(`Unsupported PNG format: ${width}x${height} bd=${bitDepth} ct=${colorType}`);
  }
  const bpp = colorType === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  if (raw.byteLength < height * (stride + 1)) throw new Error('Truncated PNG image data');
  const decoded = new Uint8Array(width * height * bpp);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const val = raw[src + x];
      const left = x >= bpp ? decoded[dst + x - bpp] : 0;
      const up = y > 0 ? decoded[dst - stride + x] : 0;
      const ul = x >= bpp && y > 0 ? decoded[dst - stride + x - bpp] : 0;
      let recon = val;
      if (filter === 1) recon = val + left;
      else if (filter === 2) recon = val + up;
      else if (filter === 3) recon = val + ((left + up) >> 1);
      else if (filter === 4) recon = val + paethPredictor(left, up, ul);
      else if (filter !== 0) throw new Error(`Unsupported PNG filter ${filter}`);
      decoded[dst + x] = recon & 255;
    }
  }
  if (bpp === 4) return { width, height, data: decoded };
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    rgba[i * 4] = decoded[i * 3];
    rgba[i * 4 + 1] = decoded[i * 3 + 1];
    rgba[i * 4 + 2] = decoded[i * 3 + 2];
    rgba[i * 4 + 3] = 255;
  }
  return { width, height, data: rgba };
};

const extractLayerSlice = (img, cols, tilePx, layerIndex) => {
  const out = new Uint8Array(tilePx * tilePx * 4);
  const x0 = (layerIndex % cols) * tilePx;
  const y0 = Math.floor(layerIndex / cols) * tilePx;
  if (x0 + tilePx > img.width || y0 + tilePx > img.height) {
    throw new Error(`Layer ${layerIndex} out of bounds for ${img.width}x${img.height}`);
  }
  const rowStride = img.width * 4;
  const tileRow = tilePx * 4;
  for (let y = 0; y < tilePx; y += 1) {
    const srcOff = (y0 + y) * rowStride + x0 * 4;
    out.set(img.data.subarray(srcOff, srcOff + tileRow), y * tileRow);
  }
  return out;
};

const parseGlbChunks = (bytes) => {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buf.byteLength < 20 || buf.readUInt32LE(0) !== 0x46546c67) return null;
  const jsonLen = buf.readUInt32LE(12);
  if (buf.readUInt32LE(16) !== 0x4e4f534a || 20 + jsonLen > buf.byteLength) return null;
  const json = JSON.parse(buf.subarray(20, 20 + jsonLen).toString('utf8'));
  const binOff = 20 + jsonLen;
  const bin =
    binOff + 8 <= buf.byteLength && buf.readUInt32LE(binOff + 4) === 0x004e4942
      ? buf.subarray(binOff + 8, binOff + 8 + buf.readUInt32LE(binOff))
      : Buffer.alloc(0);
  return { json, bin };
};

const readGlbAccessor = (json, bin, idx, meshoptDecoder) => {
  if (idx === undefined) return null;
  const acc = json.accessors?.[idx];
  const bv = acc ? json.bufferViews?.[acc.bufferView] : null;
  if (!acc || !bv) return null;
  const ext = bv.extensions?.EXT_meshopt_compression;
  let data;
  if (ext) {
    if (!meshoptDecoder) throw new Error('Meshopt decoder required for compressed GLB attributes');
    const src = new Uint8Array(bin.buffer, bin.byteOffset + (ext.byteOffset || 0), ext.byteLength);
    data = new Uint8Array(bv.byteLength);
    meshoptDecoder.decodeGltfBuffer(data, ext.count, ext.byteStride, src, ext.mode, ext.filter);
  } else {
    data = new Uint8Array(bin.buffer, bin.byteOffset + (bv.byteOffset || 0), bv.byteLength);
  }
  const compSize = acc.componentType === 5126 ? 4 : 2;
  const stride = ext ? ext.byteStride : bv.byteStride || compSize * 2;
  return { acc, data, stride, compSize };
};

const readUvPair = (view, offset, compType, compSize) =>
  compType === 5126
    ? [view.getFloat32(offset, true), view.getFloat32(offset + compSize, true)]
    : [view.getUint16(offset, true) / 65535, view.getUint16(offset + compSize, true) / 65535];

const scanPrimitiveLayers = (parsed, prim, mat, meshoptDecoder, outLayers) => {
  const terrain = mat.extras?.ashfoxTerrainArray;
  const sss = mat.extras?.ashfoxSss;
  const scatterGrid = mat.extras?.ashfoxScatterGrid;
  if (terrain && Number.isInteger(terrain.layerCount) && !terrain.scatter) {
    const r = readGlbAccessor(parsed.json, parsed.bin, prim.attributes?.TEXCOORD_1, meshoptDecoder);
    if (!r) return;
    const view = new DataView(r.data.buffer, r.data.byteOffset, r.data.byteLength);
    const base = r.acc.byteOffset || 0;
    for (let i = 0; i < r.acc.count; i += 1) {
      const [, v] = readUvPair(view, base + i * r.stride, r.acc.componentType, r.compSize);
      const layer = Math.round(v * 255);
      if (layer >= 0 && layer < terrain.layerCount) outLayers.add(layer);
    }
    return;
  }
  const grid = terrain?.scatter
    ? [terrain.cols, terrain.rows]
    : sss?.grid || scatterGrid?.packed || null;
  if (!grid || !Number.isInteger(grid[0]) || !Number.isInteger(grid[1])) return;
  const r = readGlbAccessor(parsed.json, parsed.bin, prim.attributes?.TEXCOORD_0, meshoptDecoder);
  if (!r) return;
  const view = new DataView(r.data.buffer, r.data.byteOffset, r.data.byteLength);
  const base = r.acc.byteOffset || 0;
  for (let i = 0; i < r.acc.count; i += 1) {
    const [u, v] = readUvPair(view, base + i * r.stride, r.acc.componentType, r.compSize);
    const col = Math.max(0, Math.min(grid[0] - 1, Math.floor(u * grid[0])));
    const row = Math.max(0, Math.min(grid[1] - 1, Math.floor(v * grid[1])));
    outLayers.add(row * grid[0] + col);
  }
};

const isWorldArrayMaterial = (mat) => {
  const terrain = mat?.extras?.ashfoxTerrainArray;
  if (terrain && Number.isInteger(terrain.layerCount) && Number.isInteger(terrain.tilePx)) {
    return true;
  }
  return Boolean(mat?.extras?.ashfoxSss?.grid || mat?.extras?.ashfoxScatterGrid?.packed);
};

/**
 * Computes the deterministic union of all reachable terrain array layers across chunks, HLOD,
 * foliage, scatter, emissive layers, and border layers, plus a verified total remap table.
 */
const buildReachableLayerIndex = (glbEntries, meshoptDecoder) => {
  let meta = null;
  const used = new Set();
  for (const [, bytes] of glbEntries) {
    const parsed = parseGlbChunks(bytes);
    if (!parsed) continue;
    const materials = parsed.json.materials || [];
    for (const mat of materials) {
      const a = mat?.extras?.ashfoxTerrainArray;
      if (a && Number.isInteger(a.layerCount) && Number.isInteger(a.tilePx) && !a.scatter) {
        if (!meta) {
          meta = a;
        } else if (
          meta.cols !== a.cols ||
          meta.rows !== a.rows ||
          meta.tilePx !== a.tilePx ||
          meta.layerCount !== a.layerCount
        ) {
          throw new Error('Inconsistent ashfoxTerrainArray metadata across world GLBs');
        }
      }
    }
    for (const mesh of parsed.json.meshes || []) {
      for (const prim of mesh.primitives || []) {
        const mat = materials[prim.material];
        if (!mat || !isWorldArrayMaterial(mat)) continue;
        scanPrimitiveLayers(parsed, prim, mat, meshoptDecoder, used);
      }
    }
  }
  if (!meta) return null;
  for (const em of meta.emissiveLayers || []) {
    if (Number.isInteger(em.layer) && em.layer >= 0 && em.layer < meta.layerCount) {
      used.add(em.layer);
    }
  }
  let added = true;
  while (added) {
    added = false;
    for (const layer of [...used]) {
      const border = meta.layers?.[layer]?.borderLayer;
      if (
        Number.isInteger(border) &&
        border >= 0 &&
        border < meta.layerCount &&
        !used.has(border)
      ) {
        used.add(border);
        added = true;
      }
    }
  }
  const sourceLayers = [...used].sort((a, b) => a - b);
  if (sourceLayers.length === 0) throw new Error('World terrain array has zero reachable layers');
  const remap = new Array(meta.layerCount).fill(-1);
  for (let i = 0; i < sourceLayers.length; i += 1) remap[sourceLayers[i]] = i;
  for (const layer of sourceLayers) {
    if (remap[layer] < 0 || remap[layer] >= sourceLayers.length) {
      throw new Error(`Incomplete preview layer remap for source layer ${layer}`);
    }
  }
  return {
    sourceCols: meta.cols,
    sourceRows: meta.rows,
    tilePx: meta.tilePx,
    sourceLayerCount: meta.layerCount,
    sourceLayers,
    remap,
    layerCount: sourceLayers.length,
    isIdentity:
      sourceLayers.length === meta.layerCount && sourceLayers.every((src, idx) => src === idx),
    mipLevels: Math.floor(Math.log2(meta.tilePx)) + 1,
  };
};

const computePreviewGeneration = (sourceHashes, layerIndex, profile = CANONICAL_UASTC_PROFILE) =>
  sha256Hex(
    JSON.stringify({
      schemaVersion: PREVIEW_ATLAS_SCHEMA_VERSION,
      encoder: PREVIEW_ENCODER_ID,
      profile: {
        codec: profile.codec,
        uastcLevel: profile.uastcLevel ?? 0,
        rdoScalar: profile.rdoScalar ?? 0,
        zstdLevel: profile.zstdLevel ?? 0,
        qualityLevel: profile.qualityLevel ?? 0,
        compressionLevel: profile.compressionLevel ?? 0,
      },
      sourceHashes,
      sourceCols: layerIndex.sourceCols,
      sourceRows: layerIndex.sourceRows,
      sourceLayerCount: layerIndex.sourceLayerCount,
      tilePx: layerIndex.tilePx,
      sourceLayers: layerIndex.sourceLayers,
    }),
  ).slice(0, 16);

const validateRemap = (remap, sourceLayerCount, layerCount) => {
  if (!Array.isArray(remap) || remap.length !== sourceLayerCount) {
    throw new Error('Preview atlas remap length mismatch');
  }
  const seen = new Set();
  for (let i = 0; i < remap.length; i += 1) {
    const mapped = remap[i];
    if (!Number.isInteger(mapped) || mapped < -1 || mapped >= layerCount) {
      throw new Error(`Preview atlas remap entry out of bounds at ${i}: ${mapped}`);
    }
    if (mapped >= 0) {
      if (seen.has(mapped)) throw new Error(`Duplicate preview atlas remap target: ${mapped}`);
      seen.add(mapped);
    }
  }
  if (seen.size !== layerCount) {
    throw new Error(`Preview atlas remap is not surjective: ${seen.size} !== ${layerCount}`);
  }
};

const validatePreviewAtlasDescriptor = (raw, expectedGeneration) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Preview atlas descriptor must be an object');
  }
  if (raw.schemaVersion !== PREVIEW_ATLAS_SCHEMA_VERSION) {
    throw new Error(`Unsupported preview atlas schemaVersion: ${raw.schemaVersion}`);
  }
  if (typeof raw.generation !== 'string' || !/^[a-f0-9]{16}$/u.test(raw.generation)) {
    throw new Error(`Invalid preview atlas generation: ${raw.generation}`);
  }
  if (expectedGeneration && raw.generation !== expectedGeneration) {
    throw new Error(
      `Preview atlas generation mismatch: ${raw.generation} !== ${expectedGeneration}`,
    );
  }
  if (
    !Number.isSafeInteger(raw.tilePx) ||
    raw.tilePx < 4 ||
    (raw.tilePx & (raw.tilePx - 1)) !== 0
  ) {
    throw new Error(`Invalid preview atlas tilePx: ${raw.tilePx}`);
  }
  if (!Number.isSafeInteger(raw.layerCount) || raw.layerCount < 1 || raw.layerCount > 255) {
    throw new Error(`Invalid preview atlas layerCount: ${raw.layerCount}`);
  }
  const expectedMips = Math.floor(Math.log2(raw.tilePx)) + 1;
  if (raw.mipLevels !== expectedMips) {
    throw new Error(`Invalid preview atlas mipLevels: ${raw.mipLevels} !== ${expectedMips}`);
  }
  if (!Number.isSafeInteger(raw.sourceLayerCount) || raw.sourceLayerCount < raw.layerCount) {
    throw new Error(`Invalid preview atlas sourceLayerCount: ${raw.sourceLayerCount}`);
  }
  validateRemap(raw.remap, raw.sourceLayerCount, raw.layerCount);
  if (raw.basisFormat !== 'UASTC' && raw.basisFormat !== 'ETC1S') {
    throw new Error(`Unsupported preview atlas basisFormat: ${raw.basisFormat}`);
  }
  if (!raw.arrays || typeof raw.arrays !== 'object') {
    throw new Error('Preview atlas descriptor missing arrays');
  }
  for (const slot of PREVIEW_SLOTS) {
    const entry = raw.arrays[slot.id];
    if (!entry || typeof entry !== 'object') {
      throw new Error(`Preview atlas descriptor missing slot ${slot.id}`);
    }
    if (
      !Number.isSafeInteger(entry.size) ||
      entry.size <= 0 ||
      entry.size > PREVIEW_MAX_FILE_BYTES
    ) {
      throw new Error(`Preview atlas slot ${slot.id} size invalid: ${entry.size}`);
    }
    if (typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(entry.sha256)) {
      throw new Error(`Preview atlas slot ${slot.id} invalid sha256`);
    }
  }
  return raw;
};

const copyBasisTranscoderAssets = (root, outDir) => {
  const srcDir = path.join(root, 'node_modules/three/examples/jsm/libs/basis');
  const dstDir = path.join(outDir, PREVIEW_BASIS_DIR);
  fs.mkdirSync(dstDir, { recursive: true });
  const out = {};
  for (const [key, file] of [
    ['js', 'basis_transcoder.js'],
    ['wasm', 'basis_transcoder.wasm'],
  ]) {
    const bytes = fs.readFileSync(path.join(srcDir, file));
    const sha256 = sha256Hex(bytes);
    fs.writeFileSync(path.join(dstDir, file), bytes);
    out[key] = {
      path: `${PREVIEW_BASIS_DIR}/${file}`,
      size: bytes.byteLength,
      sha256,
      url: `/media/catalog/${PREVIEW_BASIS_DIR}/${file}?v=${sha256.slice(0, 12)}`,
    };
  }
  return out;
};

const hasTerrainAtlasSheets = (relFiles) => {
  const set = new Set(relFiles.map(([rel]) => rel));
  return PREVIEW_SLOTS.every((slot) => set.has(slot.pngRel));
};

module.exports = {
  CANONICAL_UASTC_PROFILE,
  PREVIEW_ATLAS_FILE,
  PREVIEW_ATLAS_SCHEMA_VERSION,
  PREVIEW_ENCODER_ID,
  PREVIEW_MAX_FILE_BYTES,
  PREVIEW_SLOTS,
  buildReachableLayerIndex,
  computePreviewGeneration,
  copyBasisTranscoderAssets,
  decodePngRgba,
  extractLayerSlice,
  hasTerrainAtlasSheets,
  sha256Hex,
  validatePreviewAtlasDescriptor,
};

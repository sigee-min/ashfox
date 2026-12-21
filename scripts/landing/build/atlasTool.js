'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { pathToFileURL } = require('node:url');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const {
  CANONICAL_UASTC_PROFILE,
  PREVIEW_ATLAS_FILE,
  PREVIEW_ATLAS_SCHEMA_VERSION,
  PREVIEW_ENCODER_ID,
  PREVIEW_MAX_FILE_BYTES,
  PREVIEW_SLOTS,
  buildReachableLayerIndex,
  computePreviewGeneration,
  decodePngRgba,
  extractLayerSlice,
  sha256Hex,
  validatePreviewAtlasDescriptor,
} = require('./previewAtlas');

const repoRoot = path.resolve(__dirname, '../../..');
const encoderDir = path.join(repoRoot, 'node_modules/ktx2-encoder/dist/basis');
const transcoderDir = path.join(repoRoot, 'node_modules/three/examples/jsm/libs/basis');
const meshoptPath = path.join(
  repoRoot,
  'node_modules/three/examples/jsm/libs/meshopt_decoder.module.js',
);

const loadBasisEncoder = async () => {
  const mod = await import(pathToFileURL(path.join(encoderDir, 'basis_encoder.js')).href);
  const wasmBinary = fs.readFileSync(path.join(encoderDir, 'basis_encoder.wasm'));
  const instance = await mod.default({ wasmBinary });
  instance.initializeBasis?.();
  return instance;
};

const loadKtxParse = async () => import(pathToFileURL(require.resolve('ktx-parse')).href);

const loadMeshoptDecoder = async () => {
  const mod = await import(pathToFileURL(meshoptPath).href);
  await mod.MeshoptDecoder.ready;
  return mod.MeshoptDecoder;
};

const loadBasisTranscoder = async () => {
  const decJs = fs.readFileSync(path.join(transcoderDir, 'basis_transcoder.js'), 'utf8');
  const factory = new Function(
    'module',
    'exports',
    'require',
    '__dirname',
    `${decJs}; return typeof BASIS !== "undefined" ? BASIS : module.exports;`,
  )({ exports: {} }, {}, require, transcoderDir);
  const mod = await factory({
    wasmBinary: fs.readFileSync(path.join(transcoderDir, 'basis_transcoder.wasm')),
  });
  mod.initializeBasis();
  return mod;
};

const encodeBatch = (encMod, layers, tilePx, opts) => {
  const enc = new encMod.BasisEncoder();
  try {
    enc.setDebug(false);
    enc.setStatusOutput(false);
    enc.setCreateKTX2File(true);
    enc.setTexType(1); // cBASISTexType2DArray
    enc.setMipGen(true);
    enc.setMipWrapping(true);
    enc.setMipSRGB(opts.srgb);
    enc.setKTX2AndBasisSRGBTransferFunc(opts.srgb);
    enc.setPerceptual(opts.srgb);
    if (opts.normalRenorm) enc.setMipRenormalize(true);
    enc.setForceAlpha(true);
    enc.setCheckForAlpha(false);
    if (opts.codec === 'uastc') {
      enc.setUASTC(true);
      enc.setPackUASTCFlags(opts.uastcLevel);
      enc.setKTX2UASTCSupercompression(false);
      if (opts.rdoScalar > 0) {
        enc.setRDOUASTC(true);
        enc.setRDOUASTCQualityScalar(opts.rdoScalar);
      }
    } else {
      enc.setUASTC(false);
      enc.setQualityLevel(opts.qualityLevel);
      enc.setETC1SCompressionLevel(opts.compressionLevel);
    }
    for (let i = 0; i < layers.length; i += 1) {
      if (!enc.setSliceSourceImage(i, layers[i], tilePx, tilePx, 0)) {
        throw new Error(`BasisEncoder setSliceSourceImage failed for slice ${i}`);
      }
    }
    let cap = Math.ceil(layers.length * tilePx * tilePx * 4 * 1.5) + 1024 * 1024;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const out = new Uint8Array(cap);
      const len = enc.encode(out);
      if (len > 0) return out.slice(0, len);
      cap *= 2;
    }
    throw new Error('BasisEncoder encode failed');
  } finally {
    enc.delete();
  }
};

const runWorkerBatch = async () => {
  const { tilePx, opts, layers } = workerData;
  const encMod = await loadBasisEncoder();
  const encoded = encodeBatch(encMod, layers, tilePx, opts);
  parentPort.postMessage(encoded, [encoded.buffer]);
};

const encodeArrayParallel = async (layers, tilePx, opts) => {
  if (opts.codec !== 'uastc') {
    const encMod = await loadBasisEncoder();
    return encodeBatch(encMod, layers, tilePx, opts);
  }
  const batchSize = opts.batchSize || 16;
  const batches = [];
  for (let start = 0; start < layers.length; start += batchSize) {
    batches.push(layers.slice(start, Math.min(layers.length, start + batchSize)));
  }
  const maxWorkers = Math.min(4, Math.max(1, os.availableParallelism() >> 1), batches.length);
  const results = new Array(batches.length);
  let nextIdx = 0;
  const spawnNext = async () => {
    while (nextIdx < batches.length) {
      const idx = nextIdx;
      nextIdx += 1;
      results[idx] = await new Promise((resolve, reject) => {
        const worker = new Worker(__filename, {
          workerData: { tilePx, opts, layers: batches[idx] },
        });
        worker.once('message', resolve);
        worker.once('error', reject);
        worker.once('exit', (code) => {
          if (code !== 0) reject(new Error(`Atlas encoder worker exited with code ${code}`));
        });
      });
    }
  };
  await Promise.all(Array.from({ length: maxWorkers }, spawnNext));

  const { read, write } = await loadKtxParse();
  const merged = read(results[0]);
  const rawLevels = merged.levels.map((lv) => [lv.levelData]);
  for (let b = 1; b < results.length; b += 1) {
    const part = read(results[b]);
    if (part.levels.length !== merged.levels.length) {
      throw new Error('Mismatched mip level count across KTX2 array batches');
    }
    for (let lv = 0; lv < part.levels.length; lv += 1) {
      rawLevels[lv].push(part.levels[lv].levelData);
    }
  }
  merged.layerCount = layers.length;
  merged.supercompressionScheme = opts.zstdLevel > 0 ? 2 : 0;
  for (let lv = 0; lv < rawLevels.length; lv += 1) {
    const concat = Buffer.concat(rawLevels[lv]);
    const levelData =
      opts.zstdLevel > 0
        ? new Uint8Array(
            zlib.zstdCompressSync(concat, {
              params: { [zlib.constants.ZSTD_c_compressionLevel]: opts.zstdLevel },
            }),
          )
        : new Uint8Array(concat);
    merged.levels[lv] = { levelData, uncompressedByteLength: concat.byteLength };
  }
  return write(merged, { keepWriter: true });
};

const verifyKtx2RoundTrip = (decMod, ktxBytes, expectedLayers, expectedTilePx, expectedMips) => {
  const kf = new decMod.KTX2File(ktxBytes);
  try {
    if (!kf.isValid() || !kf.startTranscoding()) throw new Error('Generated KTX2 array is invalid');
    const layers = kf.getLayers() || 1;
    const width = kf.getWidth();
    const height = kf.getHeight();
    const levels = kf.getLevels();
    if (
      layers !== expectedLayers ||
      width !== expectedTilePx ||
      height !== expectedTilePx ||
      levels !== expectedMips
    ) {
      throw new Error(
        `KTX2 array contract mismatch: got ${width}x${height}x${layers} mips=${levels}`,
      );
    }
    const bc7Size = kf.getImageTranscodedSizeInBytes(0, 0, 0, 6);
    if (!kf.transcodeImage(new Uint8Array(bc7Size), 0, 0, 0, 6, 0, -1, -1)) {
      throw new Error('Generated KTX2 array failed BC7 transcode verification');
    }
  } finally {
    kf.close();
    kf.delete();
  }
};

const encodeWorldPreviewAtlas = async (worldDir, outDir, profile = CANONICAL_UASTC_PROFILE) => {
  const meshopt = await loadMeshoptDecoder();
  const glbEntries = [];
  const walk = (dir, relBase = '') => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, ent.name);
      const rel = relBase ? path.posix.join(relBase, ent.name) : ent.name;
      if (ent.isDirectory()) walk(abs, rel);
      else if (ent.name.endsWith('.glb')) glbEntries.push([rel, fs.readFileSync(abs)]);
    }
  };
  walk(worldDir);
  const layerIndex = buildReachableLayerIndex(glbEntries, meshopt);
  if (!layerIndex) return null;

  const sourceHashes = {};
  const slotDecoded = {};
  for (const slot of PREVIEW_SLOTS) {
    const pngBytes = fs.readFileSync(path.join(worldDir, slot.pngRel));
    sourceHashes[slot.id] = sha256Hex(pngBytes);
    const decoded = decodePngRgba(pngBytes);
    slotDecoded[slot.id] = layerIndex.sourceLayers.map((srcIdx) =>
      extractLayerSlice(decoded, layerIndex.sourceCols, layerIndex.tilePx, srcIdx),
    );
  }
  const generation = computePreviewGeneration(sourceHashes, layerIndex, profile);
  const decMod = await loadBasisTranscoder();
  const arrays = {};

  for (const slot of PREVIEW_SLOTS) {
    const ktxBytes = await encodeArrayParallel(slotDecoded[slot.id], layerIndex.tilePx, {
      ...profile,
      srgb: slot.srgb,
      normalRenorm: slot.normalRenorm,
    });
    if (ktxBytes.byteLength > PREVIEW_MAX_FILE_BYTES) {
      throw new Error(`Preview KTX2 array ${slot.id} exceeds 16 MiB cap: ${ktxBytes.byteLength} B`);
    }
    verifyKtx2RoundTrip(
      decMod,
      ktxBytes,
      layerIndex.layerCount,
      layerIndex.tilePx,
      layerIndex.mipLevels,
    );
    const dest = path.join(outDir, slot.ktxRel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, ktxBytes);
    arrays[slot.id] = {
      path: slot.ktxRel,
      size: ktxBytes.byteLength,
      sha256: sha256Hex(ktxBytes),
      srgb: slot.srgb,
      hasAlpha: slot.hasAlpha,
    };
  }

  const descriptor = validatePreviewAtlasDescriptor({
    schemaVersion: PREVIEW_ATLAS_SCHEMA_VERSION,
    encoder: PREVIEW_ENCODER_ID,
    generation,
    codec: profile.codec,
    basisFormat: profile.basisFormat,
    tilePx: layerIndex.tilePx,
    layerCount: layerIndex.layerCount,
    mipLevels: layerIndex.mipLevels,
    sourceCols: layerIndex.sourceCols,
    sourceRows: layerIndex.sourceRows,
    sourceLayerCount: layerIndex.sourceLayerCount,
    sourceLayers: layerIndex.sourceLayers,
    remap: layerIndex.remap,
    isIdentity: layerIndex.isIdentity,
    sourcePngs: Object.fromEntries(PREVIEW_SLOTS.map((s) => [s.id, s.pngRel])),
    arrays,
  });
  const descBytes = Buffer.from(JSON.stringify(descriptor));
  const descDest = path.join(outDir, PREVIEW_ATLAS_FILE);
  fs.mkdirSync(path.dirname(descDest), { recursive: true });
  fs.writeFileSync(descDest, descBytes);
  return { descriptor, descSize: descBytes.byteLength, descSha256: sha256Hex(descBytes) };
};

const main = async () => {
  if (!isMainThread) {
    await runWorkerBatch();
    return;
  }
  const [cmd, worldDir, outDir] = process.argv.slice(2);
  if (cmd !== 'encode' || !worldDir || !outDir) {
    throw new Error('Usage: node atlasTool.js encode <worldDir> <outDir>');
  }
  const result = await encodeWorldPreviewAtlas(worldDir, outDir);
  process.stdout.write(JSON.stringify(result) + '\n');
};

if (require.main === module || !isMainThread) {
  main().catch((err) => {
    process.stderr.write((err?.stack || String(err)) + '\n');
    process.exitCode = 1;
  });
}

module.exports = { encodeWorldPreviewAtlas };

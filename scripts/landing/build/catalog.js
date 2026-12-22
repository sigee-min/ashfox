'use strict';

const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { galleryDomain, is3dDomain } = require('../domains');
const {
  WORLD_DELIVERY_FILE,
  WORLD_PART_MAX_BYTES,
  isSafeRelativePath,
  validateWorldDelivery,
} = require('../worldDelivery');
const { catalogFileStem } = require('./compile');
const { inspectGlbMeta, parsePngDimensions, parseWavInfo, writeWaveSvg } = require('./inspect');
const {
  PREVIEW_ATLAS_FILE,
  PREVIEW_SLOTS,
  copyBasisTranscoderAssets,
  hasTerrainAtlasSheets,
} = require('./previewAtlas');
require('./atlasTool.js');
const { formatGlbSpecs, formatPngSpecs, formatSoundSpecs } = require('./specs');

const repoRoot = path.resolve(__dirname, '../../..');
const atlasToolPath = path.join(__dirname, 'atlasTool.js');
const sha256Full = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const hashDigest = (bytes) => sha256Full(bytes).slice(0, 12);
const withVersion = (href, bytes) => `${href}?v=${hashDigest(bytes)}`;
const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const writeFileBytes = (outDir, relPath, bytes) => {
  const dest = path.join(outDir, relPath);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, bytes);
};

const buildWorldPreviewManifest = (folder, normalized, outDir) => {
  if (!hasTerrainAtlasSheets(normalized)) return null;
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-preview-stage-'));
  try {
    for (const [rel, bytes] of normalized) {
      if (rel.endsWith('.glb') || PREVIEW_SLOTS.some((slot) => slot.pngRel === rel)) {
        writeFileBytes(stageDir, rel, bytes);
      }
    }
    const worldOutDir = path.join(outDir, folder);
    const stdout = execFileSync(
      process.execPath,
      [atlasToolPath, 'encode', stageDir, worldOutDir],
      { cwd: repoRoot, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
    );
    const encoded = JSON.parse(stdout.trim());
    if (!encoded) return null;
    const { descriptor, descSize, descSha256 } = encoded;
    const transcoder = copyBasisTranscoderAssets(repoRoot, outDir);
    const arrays = Object.fromEntries(
      Object.entries(descriptor.arrays).map(([id, entry]) => [
        id,
        {
          ...entry,
          url: `/media/catalog/${folder}/${entry.path}?v=${entry.sha256.slice(0, 12)}`,
        },
      ]),
    );
    return {
      schemaVersion: descriptor.schemaVersion,
      generation: descriptor.generation,
      codec: descriptor.codec,
      basisFormat: descriptor.basisFormat,
      tilePx: descriptor.tilePx,
      layerCount: descriptor.layerCount,
      mipLevels: descriptor.mipLevels,
      sourceCols: descriptor.sourceCols,
      sourceRows: descriptor.sourceRows,
      sourceLayerCount: descriptor.sourceLayerCount,
      remap: descriptor.remap,
      isIdentity: descriptor.isIdentity,
      sourcePngs: descriptor.sourcePngs,
      descriptor: {
        path: PREVIEW_ATLAS_FILE,
        size: descSize,
        sha256: descSha256,
        url: `/media/catalog/${folder}/${PREVIEW_ATLAS_FILE}?v=${descSha256.slice(0, 12)}`,
      },
      arrays,
      transcoder,
    };
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
};

const writeWorldDelivery = (id, folder, files, outDir) => {
  fs.rmSync(path.join(outDir, folder), { recursive: true, force: true });
  const normalized = files
    .map(([file, bytes]) => {
      const rel = path.posix.relative(folder, file);
      if (!isSafeRelativePath(rel)) throw new Error(`Unsafe world file path: ${file}`);
      return [rel, Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)];
    })
    .sort((a, b) => compareText(a[0], b[0]));
  const entries = [];
  for (const [rel, bytes] of normalized) {
    const sha256 = sha256Full(bytes);
    if (bytes.byteLength <= WORLD_PART_MAX_BYTES) {
      writeFileBytes(outDir, path.posix.join(folder, rel), bytes);
      entries.push({
        path: rel,
        size: bytes.byteLength,
        sha256,
        url: `/media/catalog/${folder}/${rel}?v=${sha256.slice(0, 12)}`,
      });
      continue;
    }
    const parts = [];
    for (let offset = 0, i = 0; offset < bytes.byteLength; offset += WORLD_PART_MAX_BYTES, i += 1) {
      const slice = bytes.subarray(
        offset,
        Math.min(offset + WORLD_PART_MAX_BYTES, bytes.byteLength),
      );
      const partRel = `${rel}.part-${String(i).padStart(3, '0')}.bin`;
      const partSha = sha256Full(slice);
      writeFileBytes(outDir, path.posix.join(folder, partRel), slice);
      parts.push({
        url: `/media/catalog/${folder}/${partRel}?v=${partSha.slice(0, 12)}`,
        size: slice.byteLength,
        sha256: partSha,
      });
    }
    entries.push({ path: rel, size: bytes.byteLength, sha256, parts });
  }
  const preview = buildWorldPreviewManifest(folder, normalized, outDir);
  const inventory = validateWorldDelivery(
    {
      schemaVersion: 1,
      id,
      baseDir: folder,
      files: entries,
      ...(preview ? { preview } : {}),
    },
    id,
  );
  const deliveryBytes = Buffer.from(JSON.stringify(inventory));
  writeFileBytes(outDir, path.posix.join(folder, WORLD_DELIVERY_FILE), deliveryBytes);
  const version = hashDigest(deliveryBytes);
  return {
    version,
    deliveryHref: `/media/catalog/${folder}/${WORLD_DELIVERY_FILE}?v=${version}`,
  };
};

const buildSoundMetadata = (asset, outDir) => {
  const wav = parseWavInfo(asset.bytes);
  const peaks = wav.peaks;
  const waveBytes = writeWaveSvg(outDir, peaks, asset.waveFile, '#e69a43');
  const thumbHref = withVersion(`/media/catalog/${asset.waveFile}`, waveBytes);
  const hasAlternate = Boolean(asset.alternateFile && asset.altBytes);
  let alternatePeaks;
  let alternateHref = null;
  let alternateWaveHref = null;
  if (hasAlternate) {
    fs.writeFileSync(path.join(outDir, asset.alternateFile), asset.altBytes);
    const altWav = parseWavInfo(asset.altBytes);
    alternatePeaks = altWav.peaks;
    const altWaveBytes = writeWaveSvg(outDir, altWav.peaks, asset.alternateWaveFile, '#e69a43');
    alternateHref = withVersion(`/media/catalog/${asset.alternateFile}`, asset.altBytes);
    alternateWaveHref = withVersion(`/media/catalog/${asset.alternateWaveFile}`, altWaveBytes);
  }
  const meta = {
    durationSec: wav.durationSec,
    sampleRate: wav.sampleRate,
    channels: wav.channels,
    loop: Boolean(asset.loop),
    hasAlternate,
    byteLength: wav.byteLength,
  };
  return {
    meta,
    specs: formatSoundSpecs(meta),
    peaks,
    alternatePeaks,
    thumbHref,
    alternateHref,
    alternateWaveHref,
  };
};

const readRenderedThumbHref = (outDir, id, requirePng) => {
  const stem = catalogFileStem(id);
  const pngPath = path.join(outDir, 'thumbs', `${stem}.png`);
  if (!fs.existsSync(pngPath)) {
    if (requirePng) {
      throw new Error(`Missing rendered WebGL PNG thumbnail for ${id}: ${pngPath}`);
    }
    return null;
  }
  return withVersion(`/media/catalog/thumbs/${stem}.png`, fs.readFileSync(pngPath));
};

const resolveEntryMedia = (entry, asset, { outDir, requirePngThumbs = false }) => {
  const { domain } = asset;
  const { format } = galleryDomain(domain);
  if (format === 'glb' || format === 'world') {
    const meta = format === 'world' ? asset.worldMeta : inspectGlbMeta(asset.bytes);
    const thumbHref = readRenderedThumbHref(outDir, entry.id, requirePngThumbs);
    return {
      meta,
      specs: formatGlbSpecs({ domain }, meta),
      thumbHref,
      alternateHref: null,
      alternateWaveHref: null,
    };
  }
  if (format === 'wav') return buildSoundMetadata(asset, outDir);
  const dims = parsePngDimensions(asset.bytes);
  const meta = {
    width: dims.width,
    height: dims.height,
    spriteProfile: asset.spriteProfile || domain,
    spriteFilter: asset.spriteFilter,
    nineSlice: asset.nineSlice ?? null,
    byteLength: asset.bytes.byteLength,
  };
  const thumbHref = withVersion(`/media/catalog/${asset.outputFile}`, asset.bytes);
  return {
    meta,
    specs: formatPngSpecs({ domain }, meta),
    thumbHref,
    alternateHref: null,
    alternateWaveHref: null,
  };
};

const buildEntryRecord = (entry, compiled, paths) => {
  const asset = compiled.get(entry.id);
  if (!asset) throw new Error(`Missing built landing asset for ${entry.id}`);
  const files = [[asset.outputFile, asset.bytes]];
  for (const extra of asset.extraFiles || []) files.push([extra.outPath, extra.bytes]);
  const isWorld = asset.domain === 'world';
  let outputHref;
  let downloadHref = null;
  let deliveryHref = null;
  if (isWorld) {
    const folder = path.posix.dirname(asset.outputFile);
    const delivery = writeWorldDelivery(entry.id, folder, files, paths.outDir);
    for (const interior of asset.interiorFiles || []) {
      writeFileBytes(paths.outDir, interior.outPath, interior.bytes);
    }
    outputHref = `/media/catalog/${asset.outputFile}?v=${delivery.version}`;
    deliveryHref = delivery.deliveryHref;
  } else {
    outputHref = withVersion(`/media/catalog/${asset.outputFile}`, asset.bytes);
    downloadHref = outputHref;
    for (const [file, bytes] of files) writeFileBytes(paths.outDir, file, bytes);
  }
  const media = resolveEntryMedia(entry, asset, paths);
  return {
    id: entry.id,
    domain: asset.domain,
    genre: entry.genre,
    category: entry.category,
    featured: Boolean(entry.featured),
    name: entry.name,
    summary: entry.summary,
    specs: media.specs,
    meta: media.meta,
    ...(media.peaks ? { peaks: media.peaks } : {}),
    ...(media.alternatePeaks ? { alternatePeaks: media.alternatePeaks } : {}),
    ...(entry.peakTimeSec !== undefined ? { peakTimeSec: entry.peakTimeSec } : {}),
    sourcePath: asset.sourcePath,
    sourceHref: `/${asset.sourcePath.replace(/^docs\//, '')}`,
    outputHref,
    ...(isWorld ? { deliveryHref } : { downloadHref }),
    thumbHref: media.thumbHref,
    alternateHref: media.alternateHref,
    alternateWaveHref: media.alternateWaveHref,
    tags: entry.tags,
  };
};

/**
 * Links each world's preview-only `interior_props` sidecar GLBs separately from standalone
 * structure assets and complete world downloads (worlds with no interior props omit the field).
 */
const attachWorldStructures = (catalog, compiled) => {
  for (const record of catalog) {
    if (record.domain !== 'world') continue;
    const interiors = compiled.get(record.id)?.structureInteriors;
    if (!interiors) continue;
    const entries = Object.entries(interiors)
      .sort(([a], [b]) => compareText(a, b))
      .map(([id, { outPath, bytes }]) => [id, withVersion(`/media/catalog/${outPath}`, bytes)]);
    if (entries.length > 0) record.structures = Object.fromEntries(entries);
    else delete record.structures;
  }
};

const applyRenderedThumbnails = (catalog, outDir) => {
  for (const record of catalog) {
    if (!is3dDomain(record.domain)) continue;
    record.thumbHref = readRenderedThumbHref(outDir, record.id, true);
  }
};

module.exports = {
  applyRenderedThumbnails,
  attachWorldStructures,
  buildEntryRecord,
};

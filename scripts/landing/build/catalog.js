'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
require('../../../scripts/tests/tsRegister.js').register();
const {
  WORLD_DELIVERY_FILE,
  buildWorldDeliveryArtifacts,
} = require('../../../packages/asset-build/src/index.ts');
const { galleryDomain, is3dDomain } = require('../domains');
const { catalogFileStem } = require('./compile');
const { inspectGlbMeta, parsePngDimensions, parseWavInfo, writeWaveSvg } = require('./inspect');
const { formatGlbSpecs, formatPngSpecs, formatSoundSpecs } = require('./specs');

const hashDigest = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 12);
const withVersion = (href, bytes) => `${href}?v=${hashDigest(bytes)}`;
const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const writeFileBytes = (outDir, relPath, bytes) => {
  const dest = path.join(outDir, relPath);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, bytes);
};

const publishHostedWorld = (id, folder, files, outDir) => {
  fs.rmSync(path.join(outDir, folder), { recursive: true, force: true });
  const sourceFiles = files
    .filter(([file]) => path.posix.relative(folder, file) !== WORLD_DELIVERY_FILE)
    .map(([file, bytes]) => ({
      path: path.posix.relative(folder, file),
      bytes: bytes instanceof Uint8Array ? bytes : Buffer.from(bytes),
    }));
  const projected = buildWorldDeliveryArtifacts(id, sourceFiles, { layout: 'hosted' });
  let deliveryBytes;
  for (const file of projected.files) {
    writeFileBytes(outDir, path.posix.join(folder, file.path), file.bytes);
    if (file.path === WORLD_DELIVERY_FILE) deliveryBytes = file.bytes;
  }
  const version = hashDigest(deliveryBytes);
  return {
    version,
    deliveryHref: `/media/catalog/${folder}/${WORLD_DELIVERY_FILE}?v=${version}`,
  };
};

const buildSoundMetadata = (asset, outDir) => {
  const wav = parseWavInfo(asset.bytes);
  const waveBytes = writeWaveSvg(outDir, wav.peaks, asset.waveFile, '#e69a43');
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
    peaks: wav.peaks,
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
    const delivery = publishHostedWorld(entry.id, folder, files, paths.outDir);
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

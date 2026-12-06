'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { GLB_DOMAINS, catalogFileStem, writeSpecimenCardSvg } = require('./compile');
const { inspectGlbMeta, parsePngDimensions, parseWavInfo, writeWaveSvg } = require('./inspect');
const { formatGlbSpecs, formatPngSpecs, formatSoundSpecs } = require('./specs');

const hashDigest = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 12);
const withVersion = (href, bytes) => `${href}?v=${hashDigest(bytes)}`;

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
    previewHref: thumbHref,
    alternateHref,
    alternateWaveHref,
  };
};

const resolveEntryMedia = (entry, asset, { outDir }) => {
  const { domain } = asset;
  if (GLB_DOMAINS.has(domain) || domain === 'world') {
    const meta = asset.worldMeta || inspectGlbMeta(asset.bytes);
    const stem = catalogFileStem(entry.id);
    const pngPath = path.join(outDir, 'thumbs', `${stem}.png`);
    const hasPng = fs.existsSync(pngPath);
    const thumbBytes = hasPng
      ? fs.readFileSync(pngPath)
      : writeSpecimenCardSvg(outDir, entry, domain, meta);
    const thumbExt = hasPng ? 'png' : 'svg';
    const thumbHref = withVersion(`/media/catalog/thumbs/${stem}.${thumbExt}`, thumbBytes);
    return {
      meta,
      specs: formatGlbSpecs({ domain }, meta),
      thumbHref,
      previewHref: thumbHref,
      alternateHref: null,
      alternateWaveHref: null,
    };
  }
  if (domain === 'sound') return buildSoundMetadata(asset, outDir);
  const dims = parsePngDimensions(asset.bytes);
  const meta = {
    width: dims.width,
    height: dims.height,
    spriteProfile: asset.spriteProfile || domain,
    nineSlice: asset.nineSlice ?? null,
    byteLength: asset.bytes.byteLength,
  };
  const thumbHref = withVersion(`/media/catalog/${asset.outputFile}`, asset.bytes);
  return {
    meta,
    specs: formatPngSpecs({ domain }, meta),
    thumbHref,
    previewHref: thumbHref,
    alternateHref: null,
    alternateWaveHref: null,
  };
};

const buildEntryRecord = (entry, compiled, paths) => {
  const asset = compiled.get(entry.id);
  if (!asset) throw new Error(`Missing built landing asset for ${entry.id}`);
  const outPath = path.join(paths.outDir, asset.outputFile);
  if (asset.domain === 'world') {
    fs.rmSync(path.dirname(outPath), { recursive: true, force: true });
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, asset.bytes);
  for (const extra of asset.extraFiles || []) {
    const extraDest = path.join(paths.outDir, extra.outPath);
    fs.mkdirSync(path.dirname(extraDest), { recursive: true });
    fs.writeFileSync(extraDest, extra.bytes);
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
    sourceHref: `/${asset.sourcePath}`,
    outputHref: withVersion(`/media/catalog/${asset.outputFile}`, asset.bytes),
    thumbHref: media.thumbHref,
    previewHref: media.previewHref,
    alternateHref: media.alternateHref,
    alternateWaveHref: media.alternateWaveHref,
    motions: media.meta.clips ?? [],
    tags: entry.tags,
  };
};

/**
 * Resolves every structure a world's settlements place to its built catalog GLB so
 * the viewer can stand the buildings on their pads (the world GLB carries terrain only).
 */
const attachWorldStructures = (catalog, compiled) => {
  const byId = new Map(catalog.map((record) => [record.id, record]));
  for (const record of catalog) {
    if (record.domain !== 'world') continue;
    const ids = compiled.get(record.id)?.structureIds || [];
    if (ids.length === 0) continue;
    record.structures = Object.fromEntries(
      ids.map((id) => {
        const structure = byId.get(id);
        if (!structure || structure.domain !== 'structure') {
          throw new Error(`World ${record.id} places missing structure asset ${id}`);
        }
        return [id, structure.outputHref];
      }),
    );
  }
};

const applyRenderedThumbnails = (catalog, outDir) => {
  for (const record of catalog) {
    if (!GLB_DOMAINS.has(record.domain) && record.domain !== 'world') continue;
    const stem = catalogFileStem(record.id);
    const pngPath = path.join(outDir, 'thumbs', `${stem}.png`);
    if (!fs.existsSync(pngPath)) continue;
    const bytes = fs.readFileSync(pngPath);
    const href = withVersion(`/media/catalog/thumbs/${stem}.png`, bytes);
    record.thumbHref = href;
    record.previewHref = href;
  }
};

module.exports = {
  applyRenderedThumbnails,
  attachWorldStructures,
  buildEntryRecord,
  withVersion,
};

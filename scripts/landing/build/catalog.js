'use strict';

const { deterministicZipEntries } = require('@ashfox/internal-contracts');
const { zipSync } = require('fflate');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { galleryDomain, is3dDomain } = require('../domains');
const { catalogFileStem } = require('./compile');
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
  const outputHref = withVersion(`/media/catalog/${asset.outputFile}`, asset.bytes);
  let downloadHref = outputHref;
  if (asset.domain === 'world') {
    const folder = path.posix.dirname(asset.outputFile);
    fs.rmSync(path.join(paths.outDir, folder), { recursive: true, force: true });
    const archive = zipSync(deterministicZipEntries(files, { level: 6 }));
    files.push([`${folder}.zip`, archive]);
    downloadHref = withVersion(`/media/catalog/${folder}.zip`, archive);
  }
  for (const [file, bytes] of files) {
    const dest = path.join(paths.outDir, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, bytes);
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
    downloadHref,
    thumbHref: media.thumbHref,
    alternateHref: media.alternateHref,
    alternateWaveHref: media.alternateWaveHref,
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
    const privateStructures = compiled.get(record.id)?.privateStructures || {};
    if (ids.length === 0) continue;
    record.structures = Object.fromEntries(
      ids.map((id) => {
        const structure = byId.get(id);
        if (structure && structure.domain === 'structure') {
          return [id, structure.outputHref];
        }
        const priv = privateStructures[id];
        if (priv) {
          return [id, withVersion(`/media/catalog/${priv.outPath}`, priv.bytes)];
        }
        throw new Error(`World ${record.id} places missing structure asset ${id}`);
      }),
    );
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

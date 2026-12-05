'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { GAME_ENTRIES } = require('../catalog/games.js');
const { GLB_DOMAINS, writeSpecimenCardSvg } = require('./compile');
const { inspectGlbMeta, parsePngDimensions, parseWavInfo, writeWaveSvg } = require('./inspect');
const { formatGlbSpecs, formatPngSpecs, formatSoundSpecs } = require('./specs');

const hashDigest = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 12);
const withVersion = (href, bytes) => `${href}?v=${hashDigest(bytes)}`;

const buildSoundMetadata = (entry, asset, outDir) => {
  const wav = parseWavInfo(asset.bytes);
  const peaks = wav.peaks;
  const waveBytes = writeWaveSvg(outDir, peaks, entry.waveFile, '#e69a43');
  const thumbHref = withVersion(entry.thumbHref, waveBytes);
  const previewHref = withVersion(`/media/catalog/${entry.waveFile}`, waveBytes);
  const hasAlternate = Boolean(entry.alternateFile && asset.altBytes);
  let alternatePeaks;
  let alternateHref = null;
  let alternateWaveHref = null;
  if (hasAlternate) {
    fs.writeFileSync(path.join(outDir, entry.alternateFile), asset.altBytes);
    const altWav = parseWavInfo(asset.altBytes);
    alternatePeaks = altWav.peaks;
    const altWaveBytes = writeWaveSvg(outDir, altWav.peaks, entry.alternateWaveFile, '#e69a43');
    alternateHref = withVersion(`/media/catalog/${entry.alternateFile}`, asset.altBytes);
    alternateWaveHref = withVersion(`/media/catalog/${entry.alternateWaveFile}`, altWaveBytes);
  }
  const meta = {
    durationSec: wav.durationSec,
    sampleRate: wav.sampleRate,
    channels: wav.channels,
    loop: Boolean(entry.loop),
    hasAlternate,
    byteLength: wav.byteLength,
  };
  return {
    meta,
    specs: formatSoundSpecs(meta),
    peaks,
    alternatePeaks,
    thumbHref,
    previewHref,
    alternateHref,
    alternateWaveHref,
  };
};

const resolveEntryMedia = (entry, asset, { outDir }) => {
  if (GLB_DOMAINS.has(entry.domain) || entry.domain === 'world') {
    const meta = asset.worldMeta || inspectGlbMeta(asset.bytes);
    const thumbBytes = writeSpecimenCardSvg(outDir, entry, meta);
    const thumbHref = withVersion(`/media/catalog/thumbs/${entry.slug}.svg`, thumbBytes);
    return {
      meta,
      specs: formatGlbSpecs(entry, meta),
      thumbHref,
      previewHref: thumbHref,
      alternateHref: null,
      alternateWaveHref: null,
    };
  }
  if (entry.domain === 'sound') return buildSoundMetadata(entry, asset, outDir);
  const dims = parsePngDimensions(asset.bytes);
  const meta = {
    width: dims.width,
    height: dims.height,
    spriteProfile: entry.spriteProfile || entry.domain,
    nineSlice: asset.spriteJson?.nineSlice ?? null,
    byteLength: asset.bytes.byteLength,
  };
  const thumbHref = withVersion(entry.thumbHref, asset.bytes);
  return {
    meta,
    specs: formatPngSpecs(entry, meta),
    thumbHref,
    previewHref: thumbHref,
    alternateHref: null,
    alternateWaveHref: null,
  };
};

const buildEntryRecord = (entry, compiled, paths) => {
  const asset = compiled.get(entry.id);
  if (!asset) throw new Error(`Missing built landing asset for ${entry.id}`);
  const outPath = path.join(paths.outDir, entry.outputFile);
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
    slug: entry.slug,
    exportId: entry.exportId,
    domain: entry.domain,
    genre: entry.genre,
    category: entry.category,
    featured: entry.featured,
    name: entry.name,
    summary: entry.summary,
    specs: media.specs,
    meta: media.meta,
    ...(media.peaks ? { peaks: media.peaks } : {}),
    ...(media.alternatePeaks ? { alternatePeaks: media.alternatePeaks } : {}),
    sourcePath: entry.sourcePath,
    sourceHref: entry.sourceHref,
    outputHref: withVersion(entry.outputHref, asset.bytes),
    thumbHref: media.thumbHref,
    previewHref: media.previewHref,
    alternateHref: media.alternateHref,
    alternateWaveHref: media.alternateWaveHref,
    motions: media.meta.clips ?? entry.motions,
    tags: entry.tags,
  };
};

/**
 * Attaches playable viewer games to their world records, resolving each asset id to the
 * built catalog href so the viewer never guesses paths. Every game also carries the
 * hashed href of the separately bundled physics runtime it loads on demand.
 */
const attachGames = (catalog, physicsHref) => {
  const byId = new Map(catalog.map((record) => [record.id, record]));
  const present = (id, domain) => byId.get(id)?.domain === domain;
  const resolve = (game, ids, domain) =>
    Object.fromEntries(
      ids.map((id) => {
        if (!present(id, domain)) {
          throw new Error(`Game ${game.id} references missing ${domain} asset ${id}`);
        }
        return [id, byId.get(id).outputHref];
      }),
    );
  // Optional ids (assets still being authored) are warned about and omitted; the viewer
  // falls back to the next candidate of each model, clip, vfx or sound list.
  const withOptional = (game, kind, domain) => {
    const optional = game.optional?.[kind] || [];
    const missing = optional.filter((id) => !present(id, domain));
    if (missing.length) console.warn(`Game ${game.id}: optional ${domain} not built: ${missing}`);
    const kept = optional.filter((id) => present(id, domain));
    return { ...resolve(game, game[kind], domain), ...resolve(game, kept, domain) };
  };
  for (const game of GAME_ENTRIES) {
    const world = byId.get(game.world);
    if (!world || world.domain !== 'world') {
      throw new Error(`Game ${game.id} references missing world ${game.world}`);
    }
    world.games = world.games || [];
    world.games.push({
      id: game.id,
      world: game.world,
      title: game.title,
      summary: game.summary,
      physicsHref,
      assets: {
        models: withOptional(game, 'models', 'model'),
        vfx: withOptional(game, 'vfx', 'vfx'),
        sounds: withOptional(game, 'sounds', 'sound'),
      },
    });
  }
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

module.exports = {
  attachGames,
  attachWorldStructures,
  buildEntryRecord,
  withVersion,
};

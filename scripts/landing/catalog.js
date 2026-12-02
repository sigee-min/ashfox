'use strict';

const { MODEL_ENTRIES } = require('./catalog/models.js');
const { STRUCTURE_ENTRIES } = require('./catalog/structures.js');
const { WORLD_ENTRIES } = require('./catalog/worlds.js');
const { VFX_ENTRIES } = require('./catalog/vfx.js');
const { SPRITE_ENTRIES, TILE_ENTRIES } = require('./catalog/sprites.js');
const { SOUND_ENTRIES } = require('./catalog/sounds.js');

const withHrefFields = (entry) => {
  const slug = entry.slug || entry.outputFile.replace(/\.[^.]+$/, '');
  const thumbHref =
    entry.domain === 'sprite' || entry.domain === 'tile'
      ? `/media/catalog/${entry.outputFile}`
      : entry.domain === 'sound'
        ? `/media/catalog/${entry.waveFile}`
        : `/media/catalog/thumbs/${slug}.png`;
  return {
    ...entry,
    slug,
    sourceHref: `/${entry.sourcePath}`,
    outputHref: `/media/catalog/${entry.outputFile}`,
    thumbHref,
    specs: entry.specs || { en: '', ko: '' },
    meta: entry.meta || {},
  };
};

const ASSET_CATALOG = [
  ...MODEL_ENTRIES,
  ...STRUCTURE_ENTRIES,
  ...WORLD_ENTRIES,
  ...VFX_ENTRIES,
  ...SPRITE_ENTRIES,
  ...TILE_ENTRIES,
  ...SOUND_ENTRIES,
].map(withHrefFields);

module.exports = { ASSET_CATALOG };

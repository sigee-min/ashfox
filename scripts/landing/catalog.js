'use strict';

const { CORE_MODEL_ENTRIES } = require('./catalog/models/core.js');
const { PROP_MODEL_ENTRIES } = require('./catalog/models/props.js');
const { SELLSWORDS_MODEL_ENTRIES } = require('./catalog/models/sellswords.js');
const { STRUCTURE_ENTRIES } = require('./catalog/structures.js');
const { WORLD_ENTRIES } = require('./catalog/worlds.js');
const { VFX_ENTRIES } = require('./catalog/vfx.js');
const { SPRITE_ENTRIES, TILE_ENTRIES } = require('./catalog/sprites.js');
const { CORE_SOUND_ROWS } = require('./catalog/sounds/core.js');
const { EFFECT_SOUND_ROWS } = require('./catalog/sounds/effects.js');
const { THORNHOLD_SOUND_ROWS } = require('./catalog/sounds/thornhold.js');

const mapSoundEntry = ([id, genre, category, featured, en, ko, enSum, koSum, tags]) => ({
  id,
  genre,
  category,
  featured,
  name: { en, ko },
  summary: { en: enSum, ko: koSum },
  tags: ['stereo', 'wav', genre, ...tags],
});

const MODEL_ENTRIES = [...CORE_MODEL_ENTRIES, ...PROP_MODEL_ENTRIES, ...SELLSWORDS_MODEL_ENTRIES];
const SOUND_ENTRIES = [...CORE_SOUND_ROWS, ...EFFECT_SOUND_ROWS, ...THORNHOLD_SOUND_ROWS].map(
  mapSoundEntry,
);

/** Expected catalog counts per domain, derived from the canonical catalog registry. */
const CATALOG_DOMAIN_COUNTS = Object.freeze({
  model: MODEL_ENTRIES.length,
  structure: STRUCTURE_ENTRIES.length,
  world: WORLD_ENTRIES.length,
  vfx: VFX_ENTRIES.length,
  sprite: SPRITE_ENTRIES.length,
  tile: TILE_ENTRIES.length,
  sound: SOUND_ENTRIES.length,
});

/** Editorial UI metadata only; compiler paths, files, and metadata derive during landing build. */
const ASSET_CATALOG = [
  ...MODEL_ENTRIES,
  ...STRUCTURE_ENTRIES,
  ...WORLD_ENTRIES,
  ...VFX_ENTRIES,
  ...SPRITE_ENTRIES,
  ...TILE_ENTRIES,
  ...SOUND_ENTRIES,
];

module.exports = { ASSET_CATALOG, CATALOG_DOMAIN_COUNTS };

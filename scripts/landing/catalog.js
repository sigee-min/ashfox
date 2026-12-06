'use strict';

const { MODEL_ENTRIES } = require('./catalog/models.js');
const { STRUCTURE_ENTRIES } = require('./catalog/structures.js');
const { WORLD_ENTRIES } = require('./catalog/worlds.js');
const { VFX_ENTRIES } = require('./catalog/vfx.js');
const { SPRITE_ENTRIES, TILE_ENTRIES } = require('./catalog/sprites.js');
const { SOUND_ENTRIES } = require('./catalog/sounds.js');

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

module.exports = { ASSET_CATALOG };

'use strict';

const { CORE_SOUND_ROWS } = require('./sounds/core.js');
const { EFFECT_SOUND_ROWS } = require('./sounds/effects.js');
const { mapSoundEntry } = require('./sounds/shared.js');
const { THORNHOLD_SOUND_ROWS } = require('./sounds/thornhold.js');

const SOUND_ENTRIES = [...CORE_SOUND_ROWS, ...EFFECT_SOUND_ROWS, ...THORNHOLD_SOUND_ROWS].map(
  mapSoundEntry,
);

module.exports = { SOUND_ENTRIES };

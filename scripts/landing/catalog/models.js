'use strict';

const { CORE_MODEL_ENTRIES } = require('./models/core.js');
const { PROP_MODEL_ENTRIES } = require('./models/props.js');
const { SELLSWORDS_MODEL_ENTRIES } = require('./models/sellswords.js');

const MODEL_ENTRIES = [...CORE_MODEL_ENTRIES, ...PROP_MODEL_ENTRIES, ...SELLSWORDS_MODEL_ENTRIES];

module.exports = { MODEL_ENTRIES };

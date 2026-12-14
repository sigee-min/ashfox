'use strict';
const assert = require('node:assert/strict');
const { readDevelopmentManifest, validateDevelopmentManifest } = require('./index');
const manifest = readDevelopmentManifest(require('node:path').resolve(__dirname, '../../..'));
assert.throws(
  () => validateDevelopmentManifest({ ...manifest, extra: true }),
  /additional properties/,
);
assert.throws(
  () =>
    validateDevelopmentManifest({ ...manifest, quality: { ...manifest.quality, complexity: {} } }),
  /required/,
);
assert.throws(() => validateDevelopmentManifest({ ...manifest, workflow: null }), /object/);
require('./inventory');

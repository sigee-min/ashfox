'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');

const [, , sprite, copy, world, cacheDir] = process.argv;
// Redirect only this sprite before the source loader and compiler read their inputs.
const read = fs.readFileSync;
fs.readFileSync = (file, ...args) => read(file === sprite ? copy : file, ...args);
require('../../../../../scripts/tests/tsRegister');
const { compileNodeBundle, readSnapshot } = require('@ashfox/asset-build');

compileNodeBundle(readSnapshot(world), 'flora-cache', undefined, { cacheDir }).then((bundle) => {
  const atlas = bundle.artifacts.find(({ path }) => path.endsWith('/textures/flora_base.png'));
  assert.ok(atlas);
  process.stdout.write(crypto.createHash('sha256').update(atlas.bytes).digest('hex'));
});

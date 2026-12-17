'use strict';

/**
 * Portable manifest contract for the SDK parity gate: required wire-level
 * constants owned by `packages/library/sdk/spec/worldManifest.ts` that every
 * engine SDK must bind without exemption.
 */

const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

const loadTs = (file) => require(path.join(REPO_ROOT, file));

/** Requires `absPath` through the CommonJS `tsRegister` hook (it follows extensionless imports). */
const requireViaTsRegister = (absPath) => {
  require('../tests/tsRegister').register();
  return require(absPath);
};

const loadSpecContract = () => {
  const { WORLD_LIGHT_BAKE } = requireViaTsRegister(
    path.join(REPO_ROOT, 'packages/library/sdk/spec/worldManifest.ts'),
  );
  return {
    lightBake: {
      kind: 'key',
      source: 'WORLD_LIGHT_BAKE',
      specType: 'WorldLightBakeSpec',
      symbols: Object.keys(WORLD_LIGHT_BAKE),
    },
    lightTint: {
      kind: 'key',
      source: 'WORLD_FACE_EDGE',
      specType: 'WorldFaceEdgeSpec',
      symbols: ['tintBits'],
    },
  };
};

module.exports = Object.freeze({ REPO_ROOT, loadSpecContract, loadTs, requireViaTsRegister });

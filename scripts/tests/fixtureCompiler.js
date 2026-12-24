'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const CACHE_SCHEMA_VERSION = 'v3';

// Fingerprint the toolchain once before forking. Hashing it inside a fixture makes
// every compiler file a runtime data dependency of every test using that fixture.
const hashDirectoryTree = (dir, relBase, hash) => {
  if (!fs.existsSync(dir)) return;
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name === 'dist' || entry.name === 'node_modules') continue;
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      hashDirectoryTree(full, rel, hash);
    } else if (entry.isFile() && /\.(?:[cm]?js|tsx?|ashfox)$/.test(entry.name)) {
      hash.update(rel);
      hash.update('\0');
      hash.update(fs.readFileSync(full));
      hash.update('\0');
    }
  }
};

const compilerSourceHash = (root) => {
  const hash = crypto.createHash('sha256');
  hash.update(CACHE_SCHEMA_VERSION);
  hash.update('\0');
  for (const rel of [
    'packages/engine-core/src',
    'packages/asset-build/src',
    'packages/audio-core/src',
    'packages/internal-contracts/src',
    'packages/library/std',
  ]) {
    hashDirectoryTree(path.join(root, rel), rel, hash);
  }
  return hash.digest('hex');
};

const prepareFixtureCompilerHash = () => {
  const {
    FIXTURE_CACHE_DIR_ENV,
    FIXTURE_COMPILER_HASH_ENV,
  } = require('../../packages/engine-core/tests/support/fixturecache.ts');
  if (!process.env[FIXTURE_CACHE_DIR_ENV]) return;
  const root = path.resolve(__dirname, '..', '..');
  process.env[FIXTURE_COMPILER_HASH_ENV] = compilerSourceHash(root);
};

module.exports = { prepareFixtureCompilerHash };

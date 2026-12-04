'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { sha256: sha256Hex } = require('../../shared');

const ROOT = path.resolve(__dirname, '../../..');
const WORKSPACE_RELATIVE_PATH = 'assets/workspaces/shared-creatures.ashfoxworkspace';
const WORKSPACE_PATH = path.join(ROOT, WORKSPACE_RELATIVE_PATH);
const SHOWCASE_RELATIVE_PATH = 'assets/showcase/shared-creatures';
const SHOWCASE_PATH = path.join(ROOT, SHOWCASE_RELATIVE_PATH);
const DESCRIPTOR_PATH = path.join(SHOWCASE_PATH, 'showcase.json');
const EXPECTED_SELECTORS = Object.freeze([
  Object.freeze({ packageName: 'models', entryName: 'griffin_boss', slug: 'griffin' }),
  Object.freeze({ packageName: 'models', entryName: 'red_fox', slug: 'fox' }),
  Object.freeze({ packageName: 'models', entryName: 'goblin_raider', slug: 'goblin' }),
]);
const GIF_LIMIT = 8 * 1024 * 1024;
const GIF_AGGREGATE_LIMIT = 16 * 1024 * 1024;
const CREATED_AT = '2026-01-01T00:00:00.000Z';

const fail = (message) => {
  throw new Error(`showcase: ${message}`);
};

const sha256 = (bytes) => `sha256:${sha256Hex(bytes)}`;

const relativePath = (file) => path.relative(ROOT, file).split(path.sep).join('/');

const requireBytes = (file, label) => {
  try {
    return fs.readFileSync(file);
  } catch {
    fail(`missing ${label}: ${relativePath(file)}`);
  }
};

const selectorKey = (selector) => `${selector.packageName}/${selector.entryName}`;

module.exports = Object.freeze({
  CREATED_AT,
  DESCRIPTOR_PATH,
  EXPECTED_SELECTORS,
  GIF_AGGREGATE_LIMIT,
  GIF_LIMIT,
  ROOT,
  SHOWCASE_PATH,
  SHOWCASE_RELATIVE_PATH,
  WORKSPACE_PATH,
  WORKSPACE_RELATIVE_PATH,
  fail,
  relativePath,
  requireBytes,
  selectorKey,
  sha256,
});

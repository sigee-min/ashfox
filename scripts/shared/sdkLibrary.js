'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { collectDirectoryFiles } = require('./index');

const SDK_ASSET_EXTENSIONS = Object.freeze(['.glsl', '.shader', '.gdshader', '.cs', '.gd']);
const SDK_BUNDLE_EXTENSIONS = Object.freeze(['.ts', ...SDK_ASSET_EXTENSIONS]);
const SDK_TEXT_EXTENSIONS = Object.freeze([...SDK_ASSET_EXTENSIONS, '.ashfox']);
const SDK_TEXT_LOADERS = Object.freeze({
  '.glsl': 'text',
  '.shader': 'text',
  '.gdshader': 'text',
  '.cs': 'text',
  '.gd': 'text',
  '.ashfox': 'text',
});

/** Collects raw source files under `<repoRoot>/library/sdk/<target>/v<major>/**` as normalized text. */
const loadSdkLibraryBundle = (repoRoot) => {
  const sdkRoot = path.join(repoRoot, 'library', 'sdk');
  const entries = {};
  if (!fs.existsSync(sdkRoot)) return entries;
  for (const { relative, fullPath } of collectDirectoryFiles(sdkRoot, {
    extensions: SDK_BUNDLE_EXTENSIONS,
  })) {
    const key = relative.replace(/\\/g, '/');
    entries[key] = fs.readFileSync(fullPath, 'utf8').replace(/\r\n/g, '\n');
  }
  return entries;
};

const registerSdkTextExtensions = (repoRoot) => {
  const extensions = require.extensions;
  for (const ext of SDK_TEXT_EXTENSIONS) {
    if (!extensions[ext]) {
      extensions[ext] = (mod, filename) => {
        mod.exports = fs.readFileSync(filename, 'utf8').replace(/\r\n/g, '\n');
      };
    }
  }
  if (!globalThis.ASHFOX_SDK_LIBRARY && repoRoot) {
    globalThis.ASHFOX_SDK_LIBRARY = loadSdkLibraryBundle(repoRoot);
  }
};

module.exports = Object.freeze({
  SDK_TEXT_EXTENSIONS,
  SDK_TEXT_LOADERS,
  loadSdkLibraryBundle,
  registerSdkTextExtensions,
});

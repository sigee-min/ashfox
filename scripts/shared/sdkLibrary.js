'use strict';

const fs = require('node:fs');
const path = require('node:path');
const flora = require('../../packages/library/sdk/spec/worldFlora.json');
const { collectDirectoryFiles } = require('./index');

const SDK_TEXT_EXTENSIONS = Object.freeze([
  '.glsl',
  '.hlsl',
  '.shader',
  '.gdshader',
  '.gdshaderinc',
  '.cs',
  '.gd',
]);
const SDK_BUNDLE_EXTENSIONS = Object.freeze(['.ts', ...SDK_TEXT_EXTENSIONS]);
const SDK_TEXT_LOADERS = Object.freeze({
  '.glsl': 'text',
  '.hlsl': 'text',
  '.shader': 'text',
  '.gdshader': 'text',
  '.gdshaderinc': 'text',
  '.cs': 'text',
  '.gd': 'text',
});

const readText = (filename) => fs.readFileSync(filename, 'utf8').replace(/\r\n/g, '\n');

/** Collects raw source files under `<repoRoot>/packages/library/sdk/<target>/v<major>/**` as normalized text. */
const loadSdkLibraryBundle = (repoRoot) => {
  const sdkRoot = path.join(repoRoot, 'packages/library/sdk');
  const entries = {};
  if (!fs.existsSync(sdkRoot)) return entries;
  for (const { relative, fullPath } of collectDirectoryFiles(sdkRoot, {
    extensions: SDK_BUNDLE_EXTENSIONS,
  })) {
    const key = relative.replace(/\\/g, '/');
    entries[key] = readText(fullPath);
  }
  return entries;
};

// Keep SDK discovery scoped to the SDK tree. The engine also needs the native
// sprites and their material module in the same injected text map.
const loadEmbeddedLibraryBundle = (repoRoot) => {
  const entries = loadSdkLibraryBundle(repoRoot);
  const modulePath = `library/${flora.materialModule}.ashfox`;
  entries[modulePath] = readText(path.join(repoRoot, 'packages', modulePath));
  for (const { path: spritePath } of flora.cells) {
    entries[spritePath] = readText(path.join(repoRoot, 'packages/engine-core', spritePath));
  }
  return entries;
};

const registerSdkTextExtensions = (repoRoot) => {
  const extensions = require.extensions;
  for (const ext of SDK_TEXT_EXTENSIONS) {
    if (!extensions[ext]) {
      extensions[ext] = (mod, filename) => {
        mod.exports = readText(filename);
      };
    }
  }
  if (!globalThis.ASHFOX_SDK_LIBRARY && repoRoot) {
    globalThis.ASHFOX_SDK_LIBRARY = loadEmbeddedLibraryBundle(repoRoot);
  }
};

module.exports = Object.freeze({
  SDK_TEXT_EXTENSIONS,
  SDK_TEXT_LOADERS,
  loadSdkLibraryBundle,
  loadEmbeddedLibraryBundle,
  registerSdkTextExtensions,
});

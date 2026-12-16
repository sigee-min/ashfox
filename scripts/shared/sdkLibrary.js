'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { collectDirectoryFiles } = require('./index');

const STANDARD_FLORA_CATALOG = 'library/std/sprite/flora/catalog.ashfox';
const STD_IMPORT_RE = /\bimport\s+"(std\/[a-z][a-z0-9_]*(?:\/[a-z][a-z0-9_]*){1,3})"/gu;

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

const addStdClosure = (repoRoot, entries, initialKey) => {
  const queue = [initialKey];
  while (queue.length > 0) {
    const key = queue.pop();
    if (Object.hasOwn(entries, key)) continue;
    const text = readText(path.join(repoRoot, 'packages', key));
    entries[key] = text;
    for (const [, spec] of text.matchAll(STD_IMPORT_RE)) {
      const target = `library/${spec}.ashfox`;
      if (!Object.hasOwn(entries, target)) queue.push(target);
    }
  }
};

// Keep SDK discovery scoped to the SDK tree. The engine also needs the canonical
// std flora catalog, its 22 sprites and their imported std material module.
const loadEmbeddedLibraryBundle = (repoRoot) => {
  const entries = loadSdkLibraryBundle(repoRoot);
  addStdClosure(repoRoot, entries, STANDARD_FLORA_CATALOG);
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

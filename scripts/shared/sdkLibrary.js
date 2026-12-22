'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { collectDirectoryFiles } = require('./index');

const STANDARD_FLORA_CATALOG = 'library/std/sprite/flora/catalog.ashfox';
const STD_IMPORT_RE = /\bimport\s+"(std\/[a-z][a-z0-9_]*(?:\/[a-z][a-z0-9_]*){1,3})"/gu;
const BEVY_EMITTER_PATH = 'packages/engine-core/src/sdk/bevy/index.ts';

const SDK_TEXT_EXTENSIONS = Object.freeze(['.glsl']);
const SDK_BUNDLE_EXTENSIONS = Object.freeze(['.ts', ...SDK_TEXT_EXTENSIONS]);
const SDK_TEXT_LOADERS = Object.freeze({ '.glsl': 'text' });
const PUBLIC_SDK_DIRS = Object.freeze(['content', 'language', 'shader-core', 'spec', 'three']);

const LEGACY_TEXT_EXTENSIONS = Object.freeze([
  '.hlsl',
  '.shader',
  '.gdshader',
  '.gdshaderinc',
  '.cs',
  '.gd',
]);
const LEGACY_SDK_DIRS = Object.freeze(['godot', 'unity']);

const readText = (filename) => fs.readFileSync(filename, 'utf8').replace(/\r\n/g, '\n');

const readBevyAllowlist = (repoRoot) => {
  const source = readText(path.join(repoRoot, BEVY_EMITTER_PATH));
  const match = /BEVY_WORKSPACE_FILES[^=]*=\s*Object\.freeze\(\[([\s\S]*?)\]\);/u.exec(source);
  if (!match) {
    throw new Error(`Missing BEVY_WORKSPACE_FILES allowlist in ${BEVY_EMITTER_PATH}`);
  }
  return [...match[1].matchAll(/'([^']+)'/gu)].map((m) => m[1]);
};

/** Collects raw source files under the public SDK trees (`content`, `language`, `shader-core`, `spec`, `three`). */
const loadSdkLibraryBundle = (repoRoot) => {
  const sdkRoot = path.join(repoRoot, 'packages/library/sdk');
  const entries = {};
  if (!fs.existsSync(sdkRoot)) return entries;
  for (const dirName of PUBLIC_SDK_DIRS) {
    const dir = path.join(sdkRoot, dirName);
    if (!fs.existsSync(dir)) continue;
    for (const { relative, fullPath } of collectDirectoryFiles(dir, {
      extensions: SDK_BUNDLE_EXTENSIONS,
    })) {
      entries[`${dirName}/${relative.replace(/\\/g, '/')}`] = readText(fullPath);
    }
  }
  return entries;
};

const addBevyAllowlist = (repoRoot, entries) => {
  const bevyRoot = path.join(repoRoot, 'packages/library/sdk/bevy');
  if (!fs.existsSync(bevyRoot)) return;
  for (const rel of readBevyAllowlist(repoRoot)) {
    const fullPath = path.join(bevyRoot, rel);
    if (!fs.existsSync(fullPath)) {
      throw new Error(`Missing allowlisted Bevy SDK file: packages/library/sdk/bevy/${rel}`);
    }
    entries[`bevy/${rel}`] = readText(fullPath);
  }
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

/** Distribution bundle for CLI and runtime packages: public SDKs, allowlisted Bevy workspace, and std flora. */
const loadPublishedLibraryBundle = (repoRoot) => {
  const entries = loadSdkLibraryBundle(repoRoot);
  addBevyAllowlist(repoRoot, entries);
  addStdClosure(repoRoot, entries, STANDARD_FLORA_CATALOG);
  return entries;
};

// Test-host bundle only (loaded by scripts/tests/tsRegister.js for protected hooksguard.test.ts).
// Production builds call loadPublishedLibraryBundle and exclude retired trees completely (#3650).
const loadEmbeddedLibraryBundle = (repoRoot) => {
  const entries = loadPublishedLibraryBundle(repoRoot);
  const sdkRoot = path.join(repoRoot, 'packages/library/sdk');
  const legacyExts = [...SDK_TEXT_EXTENSIONS, ...LEGACY_TEXT_EXTENSIONS];
  for (const dirName of LEGACY_SDK_DIRS) {
    const dir = path.join(sdkRoot, dirName);
    if (!fs.existsSync(dir)) continue;
    for (const { relative, fullPath } of collectDirectoryFiles(dir, {
      extensions: legacyExts,
    })) {
      entries[`${dirName}/${relative.replace(/\\/g, '/')}`] = readText(fullPath);
    }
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
    globalThis.ASHFOX_SDK_LIBRARY = loadPublishedLibraryBundle(repoRoot);
  }
};

module.exports = Object.freeze({
  SDK_TEXT_EXTENSIONS,
  SDK_TEXT_LOADERS,
  loadSdkLibraryBundle,
  loadPublishedLibraryBundle,
  loadEmbeddedLibraryBundle,
  registerSdkTextExtensions,
});

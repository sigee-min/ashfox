'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { collectDirectoryFiles } = require('./index');

const BEVY_EMITTER_PATH = 'packages/engine-core/src/sdk/bevy/index.ts';

const SDK_TEXT_EXTENSIONS = Object.freeze(['.glsl']);
const SDK_BUNDLE_EXTENSIONS = Object.freeze(['.ts', ...SDK_TEXT_EXTENSIONS]);
const SDK_TEXT_LOADERS = Object.freeze({ '.glsl': 'text' });
const PUBLIC_SDK_DIRS = Object.freeze(['content', 'language', 'shader-core', 'spec', 'three']);

/** Sibling files a bundled Three.js world player fetches at runtime. */
const threeRuntimePaths = (root) => {
  const basis = path.join(root, 'node_modules/three/examples/jsm/libs/basis');
  return {
    'basis_transcoder.js': path.join(basis, 'basis_transcoder.js'),
    'basis_transcoder.wasm': path.join(basis, 'basis_transcoder.wasm'),
    'ashfox-voxel.wasm': path.join(
      root,
      'packages/library/sdk/voxel-core/generated/ashfox-voxel.wasm',
    ),
  };
};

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
    entries[path.posix.join('bevy', rel)] = readText(fullPath);
  }
};

/** Distribution bundle for CLI and runtime packages: public SDKs and the allowlisted Bevy workspace. */
const loadPublishedLibraryBundle = (repoRoot) => {
  const entries = loadSdkLibraryBundle(repoRoot);
  // Snapshot registrations when the host reads the SDK, including those made after startup.
  Object.defineProperty(entries, 'content/lightFixtures.ts', {
    enumerable: true,
    get() {
      const { worldLightFixtures } = require(
        path.join(repoRoot, 'packages/library/sdk/content/lightRegistry.ts'),
      );
      const fixtures = worldLightFixtures
        .entries()
        .map(([id, weight]) => [id, weight, worldLightFixtures.require(id).halo]);
      return `const WORLD_LIGHT_SEED = ${JSON.stringify(fixtures)} as const;`;
    },
  });
  addBevyAllowlist(repoRoot, entries);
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
  threeRuntimePaths,
  SDK_TEXT_EXTENSIONS,
  SDK_TEXT_LOADERS,
  loadSdkLibraryBundle,
  loadPublishedLibraryBundle,
  registerSdkTextExtensions,
});

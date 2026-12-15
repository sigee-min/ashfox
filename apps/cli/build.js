'use strict';

const path = require('node:path');
const fs = require('node:fs');
const esbuild = require('esbuild');
const { DOCS_TOPICS } = require('@ashfox/internal-contracts');
const { interpolateStableDocPlaceholders, readStable } = require('../../scripts/release/stable');
const { collectDirectoryFiles } = require('../../scripts/shared');
const { SDK_TEXT_LOADERS, loadEmbeddedLibraryBundle } = require('../../scripts/shared/sdkLibrary');

const repoRoot = path.resolve(__dirname, '../..');
const distOutPath = path.join(__dirname, 'dist/ashfox.cjs');

const loadDocsBundle = () => {
  const stable = readStable(repoRoot);
  const docs = {};
  for (const { topic, source } of DOCS_TOPICS) {
    const raw = fs.readFileSync(path.join(repoRoot, 'docs', source), 'utf8');
    docs[topic] = interpolateStableDocPlaceholders(raw, stable);
  }
  return docs;
};

const loadStdLibraryBundle = () => {
  const stdRoot = path.join(repoRoot, 'packages/library/std');
  const entries = {};
  if (!fs.existsSync(stdRoot)) return entries;
  for (const { relative, fullPath } of collectDirectoryFiles(stdRoot, {
    extensions: ['.ashfox'],
  })) {
    entries[`std/${relative.replace(/\.ashfox$/u, '')}`] = fs.readFileSync(fullPath, 'utf8');
  }
  return entries;
};

const commandGlobals = () => ({
  ASHFOX_VERSION: require('../../package.json').version,
  ASHFOX_STARTER: require('../../scripts/release/project').projectFiles(repoRoot),
  ASHFOX_DOCS: loadDocsBundle(),
  ASHFOX_STD_LIBRARY: loadStdLibraryBundle(),
});

const observerBundle = () =>
  esbuild.buildSync({
    entryPoints: [path.resolve(__dirname, '../../packages/render-core/src/observation/browser.ts')],
    bundle: true,
    platform: 'browser',
    target: 'es2020',
    format: 'iife',
    globalName: 'AshfoxObserver',
    loader: SDK_TEXT_LOADERS,
    write: false,
    minify: true,
  }).outputFiles[0].text;

const buildCli = () => {
  if (process.env.ASHFOX_CLI_PREBUILT === '1' && fs.existsSync(distOutPath)) {
    return;
  }
  const devViewer = esbuild.buildSync({
    stdin: {
      contents: "import { mountDevViewer } from '@ashfox/render-core'; mountDevViewer();",
      resolveDir: path.resolve(__dirname, '../../packages/render-core'),
      loader: 'ts',
    },
    bundle: true,
    platform: 'browser',
    target: 'es2020',
    format: 'iife',
    globalName: 'AshfoxDevViewer',
    loader: SDK_TEXT_LOADERS,
    write: false,
    minify: true,
  });
  const tempOutPath = path.join(__dirname, `dist/ashfox.cjs.tmp.${process.pid}`);
  fs.mkdirSync(path.dirname(distOutPath), { recursive: true });
  esbuild.buildSync({
    entryPoints: [path.join(__dirname, 'src/main.ts')],
    outfile: tempOutPath,
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'cjs',
    loader: SDK_TEXT_LOADERS,
    define: {
      ...Object.fromEntries(
        Object.entries(commandGlobals()).map(([key, value]) => [key, JSON.stringify(value)]),
      ),
      ASHFOX_OBSERVER_BUNDLE: JSON.stringify(observerBundle()),
      ASHFOX_DEV_VIEWER_BUNDLE: JSON.stringify(devViewer.outputFiles[0].text),
      ASHFOX_SDK_LIBRARY: JSON.stringify(loadEmbeddedLibraryBundle(repoRoot)),
    },
    banner: { js: '#!/usr/bin/env node' },
  });
  fs.chmodSync(tempOutPath, 0o755);
  fs.renameSync(tempOutPath, distOutPath);
};

if (require.main === module) buildCli();
module.exports = Object.freeze({ buildCli, commandGlobals, observerBundle });

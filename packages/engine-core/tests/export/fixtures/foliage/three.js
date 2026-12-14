'use strict';

const { buildSync } = require('esbuild');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { ChromeRenderer } = require('../../../../../../apps/cli/src/observe/chrome');
const {
  startPreparedWorldAssetServer,
} = require('../../../../../../apps/cli/src/observe/worldAssets');

module.exports = async function checkThree(sdk, bundle) {
  const probe = readFileSync(path.join(__dirname, 'browser.js'), 'utf8');
  globalThis.ASHFOX_OBSERVER_BUNDLE = buildSync({
    stdin: { contents: sdk + '\n' + probe, loader: 'ts', resolveDir: __dirname },
    bundle: true,
    write: false,
  }).outputFiles[0].text;
  const chrome = new ChromeRenderer();
  const server = await startPreparedWorldAssetServer(bundle, new Map(), []);
  try {
    const url = new URL(bundle.chunks[0].glbPath, server.manifestUrl);
    await chrome.start();
    const result = await chrome.evaluate(`checkFoliage(${JSON.stringify(url)})`);
    console.log('PASS Three GLB foliage', result);
  } finally {
    await chrome.close();
    await server.close();
    delete globalThis.ASHFOX_OBSERVER_BUNDLE;
  }
};

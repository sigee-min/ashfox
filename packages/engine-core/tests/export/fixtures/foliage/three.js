'use strict';

const { buildSync } = require('esbuild');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { ChromeRenderer } = require('../../../../../../apps/cli/src/observe/chrome');
const {
  startPreparedWorldAssetServer,
} = require('../../../../../../apps/cli/src/observe/worldAssets');
const { buildWorldGltfBundle } = require('../../../../src/export/targets/gltf/world/worldGltf');
const { parseWorldSource } = require('../../../../src/project/world');
const { compileTestWorld } = require('../../../support/world');

const source = `ashfox 1
world foliage_probe {
  import "../structures/trees/english_oak.ashfox" as english_oak;
  terrain { size = 64u; chunk_size = 64u; seed = 17; hydrology { rivers = 0; lakes = false; } }
  region flat { landform = continent; at = (0, 0); radius = 64; elevation = 12; climate = temperate; blend = 0; }
  scatter oaks { asset = english_oak; biome = any; density = 0.25; min_spacing = 8; avoid = [settlements]; }
}`;

module.exports = async function checkThree(sdk) {
  const bundle = buildWorldGltfBundle(compileTestWorld(parseWorldSource(source, 'foliage.ashfox')));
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

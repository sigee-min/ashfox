'use strict';
// Compiles one share of a world's settlement structure GLBs off the main thread.
const { parentPort } = require('node:worker_threads');
require('../../../../../scripts/tests/tsRegister');
const { compileWorldSettlementStructures } = require('@ashfox/asset-build');
const { waitForMeshoptEncoder } = require('@ashfox/engine-core');

parentPort.once('message', async ({ world, sourcePath, files }) => {
  try {
    await waitForMeshoptEncoder();
    const glbs = compileWorldSettlementStructures(world, sourcePath, files);
    parentPort.postMessage({ ok: true, glbs: [...glbs] });
  } catch (error) {
    parentPort.postMessage({ ok: false, error: String(error?.stack ?? error) });
  }
});

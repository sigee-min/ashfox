'use strict';
require('../../../../../scripts/tests/tsRegister');
const { parentPort, workerData } = require('node:worker_threads');
const { prepareObservation } = require('../../../src/observe/prepare');

void (async () => {
  const views = [];
  for (const [snapshot, options] of workerData)
    views.push((await prepareObservation(snapshot, options)).worldView);
  parentPort.postMessage(views);
})();

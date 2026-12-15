'use strict';
require('../../../../../scripts/tests/tsRegister');
const { executeWorker } = require('../../../src/workerEntry');
void executeWorker(new AbortController().signal);

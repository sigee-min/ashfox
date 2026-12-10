import { execFileSync } from 'node:child_process';

// A fresh process makes this sequence independent of the surrounding worker's
// module cache. Load the Node adapter before jsonbundle, as a previous shard
// unit would, so jsonbundle's require cannot register it a second time.
execFileSync(
  process.execPath,
  [
    '-r',
    require.resolve('../../../../scripts/tests/tsRegister'),
    '-r',
    require.resolve('../../../asset-build/src/node/nodeHash'),
    '-r',
    require.resolve('./jsonbundle.test'),
    '-e',
    `
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { digest } = require('../../../asset-build/src/shared/digest');
const { withBoundedNodeHashGuard, withSha256Hashers } = require('./hashguard');

const samples = ['ashfox-한글-😀-'.repeat(4096), Uint8Array.of(1, 2, 3)];
const assertBoundedDigests = () => {
  for (const sample of samples) {
    const expected = createHash('sha256').update(sample).digest('hex');
    const run = withBoundedNodeHashGuard(4096, () => digest(sample));
    assert.equal(run.result, expected);
    assert.ok(run.updateCalls >= (typeof sample === 'string' ? 2 : 1),
      'the registered Node adapter must remain active');
  }
};
assertBoundedDigests();

const failure = new Error('scoped hasher failed');
assert.throws(() => withSha256Hashers(
  () => assert.fail('temporary byte hasher leaked'),
  () => { throw failure; },
  () => digest(samples[0]),
), error => error === failure);
assertBoundedDigests();
`,
  ],
  { cwd: __dirname, timeout: 30_000 },
);

console.log('jsonbundle shared-worker hasher isolation ok');

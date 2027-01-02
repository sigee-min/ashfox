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
    '-e',
    `
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { digest } = require('../../../asset-build/src/shared/digest');
const { encodeUtf8Chunks, sha256PiecesDigest, sha256Utf8Summary } = require('../../src/provenance/digest');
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

const nestedText = text => {
  const hash = createHash('sha256');
  const scratch = new Uint8Array(4096);
  const byteLength = encodeUtf8Chunks(text, scratch, filled => {
    withSha256Hashers(null, null, () => sha256Utf8Summary('z'.repeat(2000)));
    hash.update(scratch.subarray(0, filled));
    return 0;
  });
  return { hex: hash.digest('hex'), byteLength };
};
const fill = count => 'a'.repeat(count);
for (const text of [
  '', 'ashfox', '한글', samples[0], fill(5000),
  // 63 carried bytes before full three-byte pieces; then the longest piece of 1025 characters.
  'é' + '한'.repeat(4096), '한'.repeat(1023) + '😀' + '한'.repeat(2048),
  ...[1022, 1023, 1024, 1025].flatMap(count =>
    ['😀', '\\ud83d', '\\ude00'].flatMap(edge => [fill(count) + edge, fill(count) + edge + fill(1100)])),
]) {
  const expected = {
    sha256: 'sha256:' + createHash('sha256').update(text, 'utf8').digest('hex'),
    byteLength: Buffer.byteLength(text),
  };
  const node = withBoundedNodeHashGuard(4096, () => sha256Utf8Summary(text));
  assert.deepEqual(node.result, expected);
  assert.ok(text ? node.updateCalls >= text.length / 1025 : node.updateCalls === 0);
  for (const hook of [null, nestedText])
    assert.deepEqual(withSha256Hashers(null, hook, () => sha256Utf8Summary(text)), expected);
}

const pieces = [0, 1, 63, 64, 65, 200].map((len, i) => Uint8Array.from({ length: len }, (_, j) => (i * 31 + j) & 255));
const piecesExpected = 'sha256:' + createHash('sha256').update(Buffer.concat(pieces)).digest('hex');
const nativePieces = withBoundedNodeHashGuard(200, () => sha256PiecesDigest(pieces));
assert.equal(nativePieces.result, piecesExpected);
assert.equal(nativePieces.updateCalls, pieces.length);
assert.equal(withSha256Hashers(null, null, () => sha256PiecesDigest(pieces)), piecesExpected);
`,
  ],
  { cwd: __dirname, timeout: 30_000 },
);

console.log('jsonbundle shared-worker hasher isolation ok');

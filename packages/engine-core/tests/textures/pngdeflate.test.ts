import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { zlibDeflateFixed } from '../../src/textures/textureRecipe/pngDeflate';
import * as tokenScratch from '../../src/textures/textureRecipe/pngTokens';

const retainedCapacity = () => tokenScratch.retainedTokenArrays().syms.length;

const verifyEncode = (input: Uint8Array, digest: string): number => {
  let peakCapacity = retainedCapacity();
  const grow = tokenScratch.growTokenArrays;
  const trackGrowth: typeof grow = (current) => {
    const next = grow(current);
    peakCapacity = Math.max(peakCapacity, next.syms.length);
    return next;
  };
  assert.ok(Reflect.set(tokenScratch, 'growTokenArrays', trackGrowth));
  try {
    const compressed = zlibDeflateFixed(input);
    assert.equal(createHash('sha256').update(compressed).digest('hex'), digest);
    assert.deepEqual(new Uint8Array(inflateSync(compressed)), input);
    return peakCapacity;
  } finally {
    assert.ok(Reflect.set(tokenScratch, 'growTokenArrays', grow));
  }
};

const zeros = new Uint8Array(1024 * 1024);
// One literal seeds the matches. DEFLATE matches cover up to 258 bytes, then a token ends the block.
const zeroTokens = 1 + Math.ceil((zeros.length - 1) / 258) + 1;
const zeroCapacity = Math.max(retainedCapacity(), 2 ** Math.ceil(Math.log2(zeroTokens)));
assert.equal(
  verifyEncode(zeros, '91cb2f7c1bd18445a39f142159fc85dde1c886140602fb3c7f4a5819a49f6db5'),
  zeroCapacity,
);

const retainedLimit = (96 * 1024) / (3 * Uint16Array.BYTES_PER_ELEMENT);
let state = 1;
const noise = Uint8Array.from({ length: 128 * 1024 }, () => {
  state ^= state << 13;
  state ^= state >>> 17;
  state ^= state << 5;
  return state >>> 24;
});
assert.ok(
  verifyEncode(noise, '89c4004bb2e8404aec3d6b9636eb69840302742585187f565586672b89ec2acd') >
    retainedLimit,
  'The high-entropy input must grow beyond the retention limit',
);
assert.ok(retainedCapacity() <= retainedLimit);
verifyEncode(
  noise.subarray(0, 64),
  '5a9d9b174c0cb2037da153b38f53bd6ca6e272157c0fa4199117f30c73732207',
);
assert.ok(retainedCapacity() <= retainedLimit);

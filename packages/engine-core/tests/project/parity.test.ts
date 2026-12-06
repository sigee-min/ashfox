import assert from 'node:assert/strict';
import {
  FNV1A_OFFSET,
  FNV1A_PRIME,
  applyEasing,
  assertClosedKeys,
  clampByte,
  encodeUtf8,
  fnv1a32,
  linearChannelToSrgb,
  modInt,
  smoothstep01,
  srgbChannelToLinear,
} from '@ashfox/internal-contracts';

assert.equal(FNV1A_OFFSET, 2166136261);
assert.equal(FNV1A_PRIME, 16777619);
assert.equal(fnv1a32(''), FNV1A_OFFSET);
assert.equal(fnv1a32('abc'), fnv1a32(encodeUtf8('abc')));
assert.notEqual(fnv1a32('abc', 1), fnv1a32('abc'));

assert.equal(modInt(-1, 4), 3);
assert.equal(modInt(5, 4), 1);
assert.equal(modInt(-8, 4), 0);

assert.equal(clampByte(-5), 0);
assert.equal(clampByte(127.6), 128);
assert.equal(clampByte(300), 255);

assert.equal(smoothstep01(0), 0);
assert.equal(smoothstep01(0.5), 0.5);
assert.equal(smoothstep01(1), 1);

assert.equal(applyEasing(0.5, 'linear'), 0.5);
assert.equal(applyEasing(0.5, 'ease_in'), 0.25);
assert.equal(applyEasing(0.5, 'ease_out'), 0.75);
assert.equal(applyEasing(0.5, 'smooth'), 0.5);
assert.equal(applyEasing(0.5, 'ease_in_out'), 0.5);
assert.equal(applyEasing(0.5, 'snap', 'step'), 0);
assert.equal(applyEasing(1, 'snap', 'step'), 1);
assert.ok(Math.abs(applyEasing(0.5, 'snap', 'power') - Math.pow(0.5, 0.38)) < 1e-12);

assert.doesNotThrow(() => assertClosedKeys({ a: 1, b: 2 }, ['a', 'b'], 'test'));
assert.throws(() => assertClosedKeys({ a: 1, bad: 2 }, ['a'], 'test'), /Unknown key "bad"/);

assert.ok(Math.abs(linearChannelToSrgb(srgbChannelToLinear(0.5)) - 0.5) < 1e-12);
assert.equal(srgbChannelToLinear(0), 0);
assert.ok(Math.abs(linearChannelToSrgb(2) - 1) < 1e-12);

console.log('internal-contracts ssot tests ok');

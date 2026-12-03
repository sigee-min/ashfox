import assert from 'node:assert/strict';
import { clampByte, smoothstep, smoothstep01 } from '../../src/math/scalar';
import { clamp01, nextPow2 } from '@ashfox/internal-contracts';
import { cleanVec3, cleanZero } from '../../src/math/vec3';

assert.equal(clamp01(-0.5), 0);
assert.equal(clamp01(0.4), 0.4);
assert.equal(clamp01(1.5), 1);

assert.equal(clampByte(-10), 0);
assert.equal(clampByte(127.6), 128);
assert.equal(clampByte(300), 255);

assert.equal(nextPow2(0), 1);
assert.equal(nextPow2(1), 1);
assert.equal(nextPow2(5), 8);
assert.equal(nextPow2(12, 16), 16);
assert.equal(nextPow2(5000, 16, 4096), 4096);

assert.equal(smoothstep01(0), 0);
assert.equal(smoothstep01(0.5), 0.5);
assert.equal(smoothstep01(1), 1);
assert.equal(smoothstep(10, 20, 5), 0);
assert.equal(smoothstep(10, 20, 15), 0.5);
assert.equal(smoothstep(10, 20, 25), 1);

assert.equal(cleanZero(-1e-13), 0);
assert.equal(cleanZero(1e-9), 1e-9);
assert.equal(cleanZero(-5e-7, { epsilon: 1e-6, decimals: 6 }), 0);
assert.equal(cleanZero(1.2345678, { epsilon: 1e-6, decimals: 6 }), 1.234568);
assert.equal(cleanZero(-5e-11, { epsilon: 1e-10, scale: 1e9 }), 0);
assert.equal(cleanZero(0.1234567894, { epsilon: 1e-10, scale: 1e9 }), 0.123456789);

assert.deepEqual(cleanVec3([-1e-13, 2, 1e-13]), [0, 2, 0]);
const frozen = cleanVec3([-5e-11, 1.2345678904, 0], {
  epsilon: 1e-10,
  scale: 1e9,
  freeze: true,
});
assert.equal(Object.isFrozen(frozen), true);
assert.deepEqual(frozen, [0, 1.23456789, 0]);

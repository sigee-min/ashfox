import assert from 'node:assert/strict';

import {
  parseHexRgb,
  parseHexRgbBytes,
  parseSurfaceColor,
  srgbLuma,
} from '../../src/textures/color';

assert.deepEqual(parseHexRgbBytes('#ff8000'), [255, 128, 0]);
assert.deepEqual(parseHexRgbBytes('#102030ff'), [16, 32, 48]);
assert.deepEqual(parseHexRgbBytes('102030', true), [16, 32, 48]);
assert.equal(parseHexRgbBytes('102030'), null);
assert.equal(parseHexRgbBytes('#12345'), null);
assert.equal(parseHexRgbBytes('#12345g'), null);
assert.equal(parseHexRgbBytes(undefined), null);

assert.deepEqual(parseHexRgb('#ff0080'), [1, 0, 128 / 255]);
assert.deepEqual(parseHexRgb('#336699aa'), [0x33 / 255, 0x66 / 255, 0x99 / 255]);
assert.equal(parseHexRgb('336699'), null);

assert.deepEqual(parseSurfaceColor('#12abEF'), { r: 0x12, g: 0xab, b: 0xef });
assert.ok(Math.abs(srgbLuma(255, 255, 255) - 1) < 1e-9);
assert.equal(srgbLuma(0, 0, 0), 0);

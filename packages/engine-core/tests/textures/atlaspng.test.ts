import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mock } from 'node:test';
import { encodeAtlasPng, encodeCanonicalPng } from '../../src/exports/atlas';
import type { CanonicalRgbaBytes } from '../../src/textures/textureRecipe/raster';

const raster =
  require('../../src/textures/textureRecipe/raster') as typeof import('../../src/textures/textureRecipe/raster');
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

const width = 64;
const height = 32;
for (const color of [
  [12, 75, 125, 255],
  [255, 192, 70, 255],
  [128, 128, 255, 255],
]) {
  const pixels = Uint8Array.from({ length: width * height * 4 }, (_, i) => color[i % 4]!);
  let scans = 0;
  let copies = 0;
  const foreign = Object.freeze({
    length: pixels.length,
    at: (index: number) => pixels[index],
    copy: () => {
      copies++;
      return pixels.slice();
    },
    *[Symbol.iterator]() {
      scans++;
      yield* pixels;
    },
  });
  const expected = encodeCanonicalPng({ width, height, rgba: foreign });
  assert.deepEqual([scans, copies], [1, 1]);
  const backing = raster.canonicalRgbaBackingBuffer;
  let reads = 0;
  const spy = mock.getter(
    raster,
    'canonicalRgbaBackingBuffer',
    () => (view: CanonicalRgbaBytes) => {
      reads++;
      assert.ok(raster.isCanonicalByteView(view));
      assert.equal(backing(view), pixels);
      return backing(view);
    },
  );
  try {
    assert.equal(digest(encodeAtlasPng(width, height, pixels)), digest(expected));
    assert.equal(reads, 1);
  } finally {
    spy.mock.restore();
  }
  assert.throws(
    () => encodeCanonicalPng({ width, height, rgba: Object.freeze({ ...foreign, at: () => 256 }) }),
    RangeError,
  );
  assert.equal(copies, 1);
  assert.throws(() => encodeAtlasPng(width, height, pixels.subarray(1)), RangeError);
}

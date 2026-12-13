import assert from 'node:assert/strict';
import { encodeRgbaBufferPng } from '@ashfox/engine-core';
import { verifyNightGateBoundaries } from './support/nightgrade';
import { verifyNpcGateBoundaries } from './support/npcgrade';
import { verifyStreetMetrics } from './support/worldgates';
import { verifyTexturePatches } from './support/texturegrade';
import { foliage, frameStats } from './support/treeframes';
import {
  countDiffPixels,
  verifyCrossRigNegatives,
  verifyRigTracking,
  withGlbDir,
} from './support/armorcapture';
import { writeArmorFixture } from './support/armorfixture';
import { verifyFlushClearanceNegative } from './support/armorclearance';

type Color = readonly [number, number, number];
const png = (width: number, height: number, color: (x: number, y: number) => Color) => {
  const bytes = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) bytes.set([...color(x, y), 255], (y * width + x) * 4);
  return Buffer.from(encodeRgbaBufferPng(bytes, width, height));
};

verifyNightGateBoundaries();
verifyNpcGateBoundaries();
const day = png(64, 450, () => [180, 180, 180]);
const street = (neon: boolean, tree: boolean) =>
  png(64, 450, (x, y) => {
    if (y < 3) return [240, 240, 240];
    if (y < 6 && neon) return [190, 10, 20];
    if (y >= 388 && tree) return [10, 100, 10];
    return [65, 60, 55];
  });
verifyStreetMetrics('transit', day, street(true, true));
assert.throws(() => verifyStreetMetrics('transit', day, street(false, true)), /neon/);
assert.throws(() => verifyStreetMetrics('transit', day, street(true, false)), /canopy/);

const colors: readonly Color[] = [
  [10, 90, 20],
  [10, 90, 85],
  [200, 50, 160],
  [180, 60, 30],
];
const canopy = png(24, 36, (x, y) => (y < 12 ? [10, 50, 200] : colors[Math.floor(x / 6)]!));
const stats = frameStats(canopy);
assert.deepEqual(stats.counts, {
  green: 144,
  teal: 144,
  blossom: 144,
  autumn: 144,
  sky: 288,
});
assert.equal(foliage(stats), 288);
assert.equal(stats.skyTopThird, 288);
assert.equal(stats.foliageRows / stats.foliageCols, 2);
const plain = png(24, 36, () => [0, 0, 0]);
const striped = png(24, 36, (x) => [x % 2 ? 24 : 23, 0, 0]);
assert.equal(countDiffPixels(striped, plain), 432);
assert.equal(countDiffPixels(plain, plain), 0);
verifyTexturePatches(striped, [['detail', 0, 0, 24, 36, 0.3]]);
assert.throws(() => verifyTexturePatches(plain, [['flat', 0, 0, 24, 36, 0.3]]), /lost texture/);

verifyFlushClearanceNegative();
const checkRigs = async () => {
  await withGlbDir(verifyCrossRigNegatives);
  for (const [rig, set, clips] of [
    ['BipedRig', 'pair', ['walk', 'reach']],
    ['QuadrupedRig', 'herd', ['walk', 'gallop']],
  ] as const) {
    await withGlbDir(async (dir) => {
      const { host, slots } = writeArmorFixture(dir, rig, set);
      await verifyRigTracking(host, slots, rig, set, [...clips], dir);
    });
  }
};
checkRigs().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

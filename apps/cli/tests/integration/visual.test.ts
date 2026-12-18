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
  png(64, 450, (_x, y) =>
    y < 3
      ? [240, 240, 240]
      : y < 6 && neon
        ? [190, 10, 20]
        : y >= 388 && tree
          ? [10, 100, 10]
          : [65, 60, 55],
  );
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
assert.equal(foliage(stats), 288);
const plain = png(24, 36, () => [0, 0, 0]);
const striped = png(24, 36, (x) => [x % 2 ? 24 : 23, 0, 0]);
assert.equal(countDiffPixels(striped, plain), 432);
verifyTexturePatches(striped, [['detail', 0, 0, 24, 36, 0.3]]);
assert.throws(() => verifyTexturePatches(plain, [['flat', 0, 0, 24, 36, 0.3]]), /lost texture/);

(async () => {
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
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

import assert from 'node:assert/strict';
import { decodePngBytesRgba } from '@ashfox/engine-core';
export type TexturePatch = readonly [
  label: string,
  x: number,
  y: number,
  width: number,
  height: number,
  minDelta: number,
];

export const verifyTexturePatches = (frame: Buffer, patches: readonly TexturePatch[]): void => {
  const image = decodePngBytesRgba(frame);
  assert.ok(image);
  for (const [label, x, y, width, height, minDelta] of patches) {
    let delta = 0;
    for (let row = y; row < y + height; row += 1) {
      for (let col = x; col < x + width - 1; col += 1) {
        const offset = (row * image.width + col) * 4;
        for (let channel = 0; channel < 3; channel += 1) {
          delta += Math.abs(image.rgba[offset + channel]! - image.rgba[offset + channel + 4]!);
        }
      }
    }
    const meanDelta = delta / ((width - 1) * height * 3);
    assert.ok(meanDelta > minDelta, `${label} lost texture detail (mean pixel delta ${meanDelta})`);
  }
};

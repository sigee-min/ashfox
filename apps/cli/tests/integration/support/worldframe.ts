import assert from 'node:assert/strict';
import { decodePngBytesRgba } from '@ashfox/engine-core';
import type { WorldShot } from './worldcapture';

export const assertWorldPng = (
  bytes: Uint8Array,
  width: number,
  height: number,
  label: string,
): NonNullable<ReturnType<typeof decodePngBytesRgba>> => {
  const image = decodePngBytesRgba(bytes);
  assert.ok(image, label);
  assert.equal(image.width, width, label);
  assert.equal(image.height, height, label);
  return image;
};
export const assertShowcaseFrame = (bytes: Buffer, shot: WorldShot, label: string) => {
  const image = assertWorldPng(bytes, shot.width, shot.height, label);
  const { rgba } = image;
  let min = 255;
  let max = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i + 3] === 0) continue;
    const value = (rgba[i]! + rgba[i + 1]! + rgba[i + 2]!) / 3;
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  assert.ok(max - min > 10, label + ' is blank or nearly uniform');
};

// Cap the long edge for software rasterization while keeping both camera poses.
export const captureSize = (shot: WorldShot, maxEdge?: number): WorldShot => {
  const edge = Math.max(shot.width, shot.height);
  if (!maxEdge || edge <= maxEdge) return shot;
  const scale = maxEdge / edge;
  return {
    ...shot,
    width: Math.max(1, Math.round(shot.width * scale)),
    height: Math.max(1, Math.round(shot.height * scale)),
  };
};

import assert from 'node:assert/strict';
import { decodePngBytesRgba } from '@ashfox/engine-core';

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

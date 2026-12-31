import assert from 'node:assert/strict';
import { buildTerrainMipChain } from '../../src/export/targets/gltf/world/terrainLayers';

type Mode = Parameters<typeof buildTerrainMipChain>[3];
const ramp = (n: number) => Array.from({ length: n }, (_, i) => [i * 4, i * 8, i * 16, 255 - i]);

// Rule, mode, width, height, RGBA texels, then the bytes of every level below the first.
const rows: [string, Mode, number, number, number[], ...number[][]][] = [
  ['alpha weight', 'srgb', 2, 1, [255, 0, 0, 255, 0, 0, 255, 85], [225, 0, 137, 170]],
  // The alpha of this block rounds down when the second and third texel swap.
  [
    'tap order',
    'srgb',
    2,
    2,
    [132, 142, 134, 230, 148, 211, 131, 22, 112, 76, 12, 255, 197, 226, 180, 91],
    [138, 143, 115, 150],
  ],
  ['transparent colour', 'srgb', 2, 1, [255, 0, 0, 0, 0, 255, 0, 0], [188, 188, 0, 0]],
  ['half rounds up', 'linear', 2, 1, [0, 1, 2, 254, 1, 2, 2, 255], [1, 2, 2, 255]],
  ['unit length', 'normal', 2, 1, [255, 128, 128, 10, 128, 255, 128, 21], [218, 218, 128, 16]],
  ['opposing normals', 'normal', 2, 1, [255, 128, 0, 9, 0, 127, 255, 9], [128, 128, 255, 9]],
  [
    'level order',
    'linear',
    4,
    2,
    ramp(8).flat(),
    [10, 20, 40, 253, 18, 36, 72, 251],
    [14, 28, 56, 252],
  ],
  ['odd edge', 'linear', 3, 3, ramp(9).flat(), [8, 16, 32, 253]],
  ['one column', 'linear', 1, 3, ramp(3).flat(), [2, 4, 8, 255]],
  ['one row', 'linear', 3, 1, ramp(3).flat(), [2, 4, 8, 255]],
];
for (const [rule, mode, width, height, texels, ...below] of rows) {
  const source = Uint8Array.from(texels);
  const levels = buildTerrainMipChain(source, width, height, mode);
  assert.deepEqual(
    levels.map(({ data }) => [...data]),
    [texels, ...below],
    rule,
  );
  assert.deepEqual([...source], texels, `${rule}: input changed`);
  assert.notEqual(levels[0]!.data.buffer, source.buffer, `${rule}: input shared`);
}
assert.throws(() => buildTerrainMipChain(new Uint8Array(15), 2, 2, 'linear'), RangeError);

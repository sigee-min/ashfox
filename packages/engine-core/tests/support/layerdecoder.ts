import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { sliceAtlasToArrayBuffer } from '../../../library/sdk/three/core/worldWaterMath';
import assert from 'node:assert/strict';
// Exercise the constants from the shipped decoders with the normalized GLB channel.
const layerDecoder = (shader: string) => {
  assert.equal(
    /float\s+_OrientMask\s*\[\s*64\s*\]|orient_mask\s*\[\s*64\s*\]|uOrientMask\s*\[\s*64\s*\]|ashfoxCellDihedral|ashfox_cell_dihedral|uAshfoxLayerOrientMask|_OrientMaskLo/.test(
      shader,
    ),
    false,
  );
  const decoder = /floor\((?:i\.uv1|UV2|vAshfoxTerrainUv1)\.y \* ([0-9.]+) \+ ([0-9.]+)\)/.exec(
    shader,
  );
  assert.ok(decoder);
  return (uv: number) =>
    Math.floor(Math.fround(Math.fround(uv * Number(decoder[1])) + Number(decoder[2])));
};
export const checkLayerDecoder = (shader: string): void => {
  const decode = layerDecoder(shader);
  for (let i = 0; i < 255; i++) {
    const uv = Math.fround(Math.round((i / 255) * 65535) / 65535);
    assert.equal(decode(uv), i);
  }
};

const sdk = (file: string) =>
  readFileSync(resolve(__dirname, '../../../library/sdk', file), 'utf8');

// Verify native slice ordering against the actual packed GLB channel. Unity
// addresses its source atlas bottom-up. Godot and Three use a top-left origin.
export function checkPackedLayers(
  uv1: ArrayLike<number>,
  count: number,
  cols: number,
  rows: number,
): void {
  const unity = sdk('unity/adapters/v6/AdapterV6.cs');
  const godot = sdk('godot/adapters/v4/terrain.gd');
  const stream = sdk('unity/core/ManifestAndStream.cs');
  assert.ok(stream.includes('_sharedNormArr, AshfoxSdkTuning.PomHeightScale'));
  assert.ok(unity.includes('layerCount > 255'));
  assert.ok(
    unity.includes(
      'int x0 = (l % cols) * tilePx; int y0 = atlas.height - (l / cols + 1) * tilePx;',
    ),
  );
  assert.ok(
    unity.includes('Graphics.CopyTexture(atlas, 0, 0, x0, y0, tilePx, tilePx, arr, l, 0, 0, 0)'),
  );
  assert.ok(godot.includes('layer_count > 255'));
  assert.ok(godot.includes('var x0 := (l % cols) * tile_px'));
  assert.ok(godot.includes('var y0 := int(l / cols) * tile_px'));
  assert.ok(godot.includes('slices.append(tile)'));
  const [cs, gd, three] = [
    'unity/adapters/v6/shaders/AshfoxWorldTerrainArray.shader',
    'godot/adapters/v4/shaders/ashfox_terrain_arr.gdshader',
    'three/adapters/v185/shaders/worldPom.glsl',
  ].map((file) => layerDecoder(sdk(file)));
  const rgba = Uint8Array.from({ length: cols * rows * 4 }, (_, i) => Math.floor(i / 4));
  const array = sliceAtlasToArrayBuffer(rgba, cols, rows, cols, 1, count);
  const vectors = new Set<number>();
  for (let i = 1; i < uv1.length; i += 2) vectors.add(Math.fround(uv1[i]!));
  for (const uv of vectors) {
    const layer = three!(uv);
    assert.ok(layer >= 0 && layer < count);
    assert.equal(uv, Math.fround(layer / 255));
    const x = cs!(uv) % cols,
      bottom = rows - Math.floor(cs!(uv) / cols) - 1;
    const top = Math.floor(gd!(uv) / cols);
    assert.equal(array[layer * 4], rgba[((rows - 1 - bottom) * cols + x) * 4]);
    assert.equal(array[layer * 4], rgba[(top * cols + (gd!(uv) % cols)) * 4]);
  }
  assert.equal(vectors.size, count);
}

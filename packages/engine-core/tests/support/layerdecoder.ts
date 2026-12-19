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

/**
 * The one terrain selection hash. Inputs are the integer world block (x, y, z) and the world seed:
 * never chunk-local coordinates and never a neighbour, so a block keeps its look across chunks,
 * LODs and later edits of the blocks around it. Disjoint bit fields pick the independent choices:
 * bits 0-9 the tile variant, bits 10-12 the orientation, bits 13-31 the road palette draw.
 */
export const worldBlockHash = (x: number, y: number, z: number, seed: number): number => {
  let h =
    Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1) ^ Math.imul(z | 0, 0x9e3779b1);
  h = (h ^ Math.imul(seed | 0, 0x85ebca77) ^ 0x7f4a7c15) | 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
};

/** Variant 0 (base), 1 or 2 drawn 70/20/10 out of 1024. */
export const blockVariant = (hash: number): number => {
  const v = hash & 0x3ff;
  return v < 717 ? 0 : v < 922 ? 1 : 2;
};

/** One of the 8 square orientations (4 quarter turns, each optionally mirrored). */
export const blockOrientation = (hash: number): number => (hash >>> 10) & 7;

/** Uniform [0, 1) draw for road palettes, independent of variant and orientation. */
export const blockPaletteUnit = (hash: number): number => (hash >>> 13) / 524288;

/**
 * Tile-local (a, b) in [0, 1]^2 under orientation `o`: bit 2 mirrors a, bits 0-1 then turn the
 * tile by quarter turns about its centre. Orientation 0 is the identity.
 */
export const orientTileLocal = (a: number, b: number, o: number): readonly [number, number] => {
  const m = o & 4 ? 1 - a : a;
  const turn = o & 3;
  return turn === 1 ? [b, 1 - m] : turn === 2 ? [1 - m, 1 - b] : turn === 3 ? [1 - b, m] : [m, b];
};

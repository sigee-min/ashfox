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

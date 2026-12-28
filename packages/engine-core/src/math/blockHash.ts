/** A number of its own for each block, so that two blocks do not ask for the same cells. */
export const blockSalt = (symbol: string, seed: number): number =>
  [...symbol].reduce((sum, char) => (Math.imul(sum, 31) + char.charCodeAt(0)) | 0, seed);

/**
 * Deterministic 3D integer coordinate hash. Inputs are integer coordinates (x, y, z) and a seed:
 * never chunk-local coordinates and never a neighbour, so a block or crown keeps its choices
 * across chunks, LODs, and later edits. Disjoint bit fields pick independent choices:
 * bits 0-9 tile variant, bits 10-12 orientation, bits 13-31 palette/road draw.
 */
export const worldBlockHash = (x: number, y: number, z: number, seed: number): number => {
  let h =
    Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1) ^ Math.imul(z | 0, 0x9e3779b1);
  h = (h ^ Math.imul(seed | 0, 0x85ebca77) ^ 0x7f4a7c15) | 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
};

/**
 * Ownership: distance from the cells of a tile to the nearest water within a band (#3716).
 * Guarantees: exact cardinal steps, 0 on water, NO_WATER_IN_BAND when none lies within the band;
 * reads only the tile and `band` cells around it.
 */

export const NO_WATER_IN_BAND = 0xffff;

/** `wet` takes cells counted from the tile corner, from `-band` up to `size + band`. */
export const waterDistances = (
  size: number,
  band: number,
  wet: (x: number, z: number) => boolean,
): Uint16Array => {
  const side = size + band * 2;
  const steps = new Int32Array(side * side);
  for (let i = 0; i < steps.length; i += 1) {
    steps[i] = wet((i % side) - band, Math.floor(i / side) - band) ? 0 : NO_WATER_IN_BAND;
  }
  // One pass from the first cell and one from the last give the exact Manhattan distance.
  for (const way of [1, -1]) {
    for (let i = way > 0 ? 0 : steps.length - 1; i >= 0 && i < steps.length; i += way) {
      if (i % side !== (way > 0 ? 0 : side - 1))
        steps[i] = Math.min(steps[i]!, steps[i - way]! + 1);
      const before = steps[i - way * side];
      if (before !== undefined) steps[i] = Math.min(steps[i]!, before + 1);
    }
  }
  return Uint16Array.from({ length: size * size }, (_, i) => {
    const step = steps[(Math.floor(i / size) + band) * side + (i % size) + band]!;
    return step <= band ? step : NO_WATER_IN_BAND;
  });
};

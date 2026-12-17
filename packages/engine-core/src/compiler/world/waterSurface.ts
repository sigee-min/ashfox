export const WATER_FLUSH_OFFSET = 0.88;
export const DRY_WATER_LEVEL = -1e6;

export const hasStandingWater = (rawLevel: number, quantizedTop: number): boolean =>
  rawLevel > quantizedTop + 0.05;

// Match the Float32 heightfield and the same tolerance for every exported water surface.
const snappedSurface = (raw: number, top: number): number =>
  Math.max(top, Math.ceil(raw - WATER_FLUSH_OFFSET - 1e-4)) + WATER_FLUSH_OFFSET;

export const oceanSurface = (seaLevel: number): number =>
  snappedSurface(Math.fround(seaLevel + WATER_FLUSH_OFFSET), Math.round(seaLevel));

export const floodFloorAt = (
  floodFloor: Float32Array | undefined,
  index: number,
  seaLevel: number,
): number => floodFloor?.[index] ?? oceanSurface(seaLevel);

/** Planning may assume sea coverage before raw water exists. Export uses only recorded water. */
export const waterSurface = (raw: number, height: number, seaFallback: number | null): number => {
  const top = Math.round(height);
  if (seaFallback !== null && height <= seaFallback) {
    if (raw <= seaFallback) return oceanSurface(seaFallback);
  } else if (!hasStandingWater(raw, top)) return DRY_WATER_LEVEL;
  return snappedSurface(raw, top);
};

export const WATER_FLUSH_OFFSET = 0.88;
export const DRY_WATER_LEVEL = -1e6;

export const hasStandingWater = (rawLevel: number, quantizedTop: number): boolean =>
  rawLevel > quantizedTop + 0.05;

/** Planning may assume sea coverage before raw water exists. Export uses only recorded water. */
export const waterSurface = (raw: number, height: number, seaFallback: number | null): number => {
  const top = Math.round(height);
  if (seaFallback !== null && height <= seaFallback) {
    if (raw <= seaFallback) return seaFallback + WATER_FLUSH_OFFSET;
  } else if (!hasStandingWater(raw, top)) return DRY_WATER_LEVEL;
  const step = Math.ceil(raw - WATER_FLUSH_OFFSET - 1e-4);
  return Math.max(top, step) + WATER_FLUSH_OFFSET;
};

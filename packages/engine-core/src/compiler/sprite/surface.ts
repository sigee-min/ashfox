import type { SpritePixelEvidence } from './contract';

/** Authored surface channel rows of a paint layer (base-36 digits aligned with its `rows`). */
export interface SurfaceRows {
  readonly heights?: readonly string[];
  readonly roughness?: readonly string[];
}

const surfaceDigit = (grid: readonly string[], x: number, y: number): number =>
  parseInt(grid[y]![x]!, 36) / 35;

/**
 * Adds the authored height and roughness at a local paint pixel to its evidence. Layers without
 * surface channels keep the evidence object as built, so ordinary sprites pay nothing per pixel.
 */
export const withSurfaceEvidence = (
  evidence: SpritePixelEvidence,
  surface: SurfaceRows,
  x: number,
  y: number,
): SpritePixelEvidence => {
  const { heights, roughness } = surface;
  if (!heights && !roughness) return evidence;
  return {
    ...evidence,
    ...(heights ? { height: surfaceDigit(heights, x, y) } : {}),
    ...(roughness ? { roughness: surfaceDigit(roughness, x, y) } : {}),
  };
};

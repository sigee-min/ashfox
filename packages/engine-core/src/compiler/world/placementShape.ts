import type { Vec3 } from '../../model/identity';

type Point = Vec3;

export interface PlacementPart {
  readonly center: Point;
  readonly footprint: readonly [number, number];
  readonly height: number;
}

export interface PlacementGeometry {
  readonly clearance?: number;
  readonly footprint: readonly [number, number];
  readonly pivot: Point;
  readonly height: number;
  /** Vertical runs relative to the model origin. Only runs starting at pivot Y need support. */
  readonly parts?: readonly PlacementPart[];
}

export const contactBounds = (
  parts: readonly PlacementPart[],
  bottom: number,
  top: number,
): PlacementGeometry => {
  let x0 = Infinity,
    x1 = -Infinity,
    z0 = Infinity,
    z1 = -Infinity;
  for (const {
    center: [x, y, z],
    footprint: [w, d],
  } of parts) {
    if (y !== bottom) continue;
    x0 = Math.min(x0, x - w / 2);
    x1 = Math.max(x1, x + w / 2);
    z0 = Math.min(z0, z - d / 2);
    z1 = Math.max(z1, z + d / 2);
  }
  return {
    footprint: [x1 - x0, z1 - z0],
    pivot: [(x0 + x1) / 2, bottom, (z0 + z1) / 2],
    height: top - bottom,
    parts,
  };
};


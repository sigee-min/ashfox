import type { StructureGrid } from '../structure/contract';
import { structureFrameOffset } from '../structure/spatial';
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

const fixtureCache = new WeakMap<StructureGrid, PlacementGeometry>();

export const measureFixture = (grid: StructureGrid): PlacementGeometry => {
  const cached = fixtureCache.get(grid);
  if (cached) return cached;
  const [w, h, d] = grid.size;
  const [ox, oy, oz] = structureFrameOffset(grid);
  const parts: PlacementPart[] = [];
  let bottom = Infinity,
    top = -Infinity;
  for (let i = 0; i < w * d; i++) {
    const x = i % w,
      z = Math.floor(i / w);

    let start = 0;
    for (let y = 0; y <= h; y++) {
      if (y < h && grid.voxels[(y * d + z) * w + x]! > 0) continue;
      if (y > start) {
        parts.push({
          center: [x + ox + 0.5, start + oy, z + oz + 0.5],
          footprint: [1, 1],
          height: y - start,
        });
        bottom = Math.min(bottom, start + oy);
        top = Math.max(top, y + oy);
      }
      start = y + 1;
    }
  }
  const geometry = contactBounds(parts, bottom, top);
  fixtureCache.set(grid, geometry);
  return geometry;
};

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

export const scaleGeometry = (g: PlacementGeometry, s: number): PlacementGeometry => {
  if (s === 1) return g;
  const point = ([x, y, z]: Point): Point => [x * s, y * s, z * s];
  const footprint = ([w, d]: readonly [number, number]): readonly [number, number] => [
    w * s,
    d * s,
  ];
  return {
    footprint: footprint(g.footprint),
    ...(g.clearance ? { clearance: g.clearance * s } : {}),
    pivot: point(g.pivot),
    height: g.height * s,
    ...(g.parts
      ? {
          parts: g.parts.map((p) => ({
            center: point(p.center),
            footprint: footprint(p.footprint),
            height: p.height * s,
          })),
        }
      : {}),
  };
};

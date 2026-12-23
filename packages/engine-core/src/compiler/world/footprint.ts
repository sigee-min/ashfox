import { round2 } from '@ashfox/internal-contracts';
import type { Vec3 } from '../../model/identity';
import type { WorldLightEnclosure } from './contractWorldEnv';
import type { FrameBox } from './lightEnclosure';
import type { PlacementGeometry, PlacementPart } from './placementShape';
import { radiusBounds, WorldBoundsIndex, type WorldXzBounds } from './spatialBins';
import type { WorldCompiledPlacement, WorldStructureRef, WorldPlacementFacing } from './contract';

export type PlacementBox = Pick<WorldCompiledPlacement, 'position' | 'footprint'> & {
  readonly facingDeg: number;
};
type Xz = readonly [number, number];

const CARDINAL_YAW: Readonly<Record<WorldPlacementFacing, Xz>> = {
  0: [1, 0],
  90: [0, 1],
  180: [-1, 0],
  270: [0, -1],
};

const yawOf = (p: { readonly facingDeg: number }): Xz => {
  const cardinal = CARDINAL_YAW[p.facingDeg as WorldPlacementFacing];
  if (cardinal) return cardinal;
  const rad = (p.facingDeg * Math.PI) / 180;
  return [Math.cos(rad), Math.sin(rad)];
};

const rotatedHalfSize = (p: PlacementBox): Xz => {
  const [c, s] = yawOf(p);
  const [w, d] = p.footprint;
  return [(Math.abs(c) * w + Math.abs(s) * d) / 2, (Math.abs(s) * w + Math.abs(c) * d) / 2];
};

export const placementBounds = (p: PlacementBox): WorldXzBounds => {
  const [x, , z] = p.position;
  const [hw, hd] = rotatedHalfSize(p);
  return { minX: x - hw, maxX: x + hw, minZ: z - hd, maxZ: z + hd };
};

export const placementWorldDirection = (
  p: Pick<PlacementBox, 'facingDeg'>,
  [x, y, z]: WorldCompiledPlacement['position'],
): WorldCompiledPlacement['position'] => {
  const [c, s] = yawOf(p);
  return [c * x + s * z, y, -s * x + c * z];
};

export const placementWorldPoint = (
  p: Pick<PlacementBox, 'position' | 'facingDeg'>,
  point: WorldCompiledPlacement['position'],
): WorldCompiledPlacement['position'] => {
  const [x, y, z] = placementWorldDirection(p, point);
  return [p.position[0] + x, p.position[1] + y, p.position[2] + z];
};

/**
 * World `(wx, wz)` in the placement's structure-local frame. Facing is a Y rotation of the
 * structure's south-facing frame (the runtime's `rotation.y = facingDeg`).
 */
const toLocal = (p: PlacementBox, wx: number, wz: number): Xz => {
  const [c, s] = yawOf(p);
  const dx = wx - p.position[0];
  const dz = wz - p.position[2];
  return [c * dx - s * dz, s * dx + c * dz];
};

/** The one oriented-footprint test used by nav, spawns, scatter, QA and audit. */
export const isPointInPlacement = (
  p: PlacementBox,
  wx: number,
  wz: number,
  margin = 0,
): boolean => {
  const yaw = yawOf(p);
  const dx = wx - p.position[0];
  const dz = wz - p.position[2];
  const lx = yaw[0] * dx - yaw[1] * dz;
  const lz = yaw[1] * dx + yaw[0] * dz;
  return (
    Math.abs(lx) <= p.footprint[0] * 0.5 + margin && Math.abs(lz) <= p.footprint[1] * 0.5 + margin
  );
};

/** Placement-local `[x, z]` offset from its centre, for shading that reads the local frame. */
export const placementLocalOffset = (p: PlacementBox, wx: number, wz: number): Xz =>
  toLocal(p, wx, wz);

/** Euclidean distance in metres from `(wx, wz)` to the oriented footprint box (0 inside). */
export const distToPlacementBox = (p: PlacementBox, wx: number, wz: number): number => {
  const [lx, lz] = toLocal(p, wx, wz);
  const dx = Math.max(0, Math.abs(lx) - p.footprint[0] * 0.5);
  const dz = Math.max(0, Math.abs(lz) - p.footprint[1] * 0.5);
  return Math.hypot(dx, dz);
};

/** World-space corners of the oriented footprint. */
export const placementCorners = (p: PlacementBox): readonly Xz[] => {
  const hw = p.footprint[0] * 0.5;
  const hd = p.footprint[1] * 0.5;
  return (
    [
      [-hw, -hd],
      [hw, -hd],
      [hw, hd],
      [-hw, hd],
    ] as const
  ).map(([lx, lz]) => {
    const [x, , z] = placementWorldPoint(p, [lx, 0, lz]);
    return [x, z];
  });
};

const EDGE_EPS = 1e-6;

/** Project centre separation and half extents onto both local frames, without building corners. */
export const placementsOverlap = (a: PlacementBox, b: PlacementBox): boolean => {
  const [cosA, sinA] = yawOf(a);
  const [cosB, sinB] = yawOf(b);
  const dx = b.position[0] - a.position[0];
  const dz = b.position[2] - a.position[2];
  // Absolute projections of one frame onto the other are symmetric under frame exchange.
  const parallel = Math.abs(cosA * cosB + sinA * sinB);
  const cross = Math.abs(cosA * sinB - sinA * cosB);
  const [aw, ad] = a.footprint;
  const [bw, bd] = b.footprint;
  return (
    Math.abs(cosA * dx - sinA * dz) + EDGE_EPS < (aw + parallel * bw + cross * bd) / 2 &&
    Math.abs(sinA * dx + cosA * dz) + EDGE_EPS < (ad + cross * bw + parallel * bd) / 2 &&
    Math.abs(cosB * dx - sinB * dz) + EDGE_EPS < (bw + parallel * aw + cross * ad) / 2 &&
    Math.abs(sinB * dx + cosB * dz) + EDGE_EPS < (bd + cross * aw + parallel * ad) / 2
  );
};

const aabbSegmentIntersects = (
  ax: number,
  az: number,
  bx: number,
  bz: number,
  hw: number,
  hd: number,
): boolean => {
  let tMin = 0;
  let tMax = 1;
  for (const [p0, dp, half] of [
    [ax, bx - ax, hw],
    [az, bz - az, hd],
  ] as const) {
    if (Math.abs(dp) < 1e-9) {
      if (Math.abs(p0) > half) return false;
      continue;
    }
    const inv = 1 / dp;
    const t1 = (-half - p0) * inv;
    const t2 = (half - p0) * inv;
    tMin = Math.max(tMin, Math.min(t1, t2));
    tMax = Math.min(tMax, Math.max(t1, t2));
    if (tMin > tMax) return false;
  }
  return true;
};

const distLocalPointToAabb = (lx: number, lz: number, hw: number, hd: number): number =>
  Math.hypot(Math.max(0, Math.abs(lx) - hw), Math.max(0, Math.abs(lz) - hd));

export const pointToSegDistSq2d = (
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number => {
  const vx = bx - ax;
  const vz = bz - az;
  const len2 = vx * vx + vz * vz;
  const t = len2 > 1e-9 ? Math.max(0, Math.min(1, ((px - ax) * vx + (pz - az) * vz) / len2)) : 0;
  const dx = px - (ax + vx * t);
  const dz = pz - (az + vz * t);
  return dx * dx + dz * dz;
};

export const distPointToSeg = (
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number => Math.sqrt(pointToSegDistSq2d(px, pz, ax, az, bx, bz));

/** Exact Euclidean distance in metres from 2D segment `[a, b]` to oriented footprint `p` (0 if intersecting). */
export const distSegmentToPlacementBox = (p: PlacementBox, a: Xz, b: Xz): number => {
  const [ax, az] = toLocal(p, a[0], a[1]);
  const [bx, bz] = toLocal(p, b[0], b[1]);
  const [hw, hd] = [p.footprint[0] * 0.5, p.footprint[1] * 0.5];
  if (aabbSegmentIntersects(ax, az, bx, bz, hw, hd)) return 0;
  let best = Math.min(distLocalPointToAabb(ax, az, hw, hd), distLocalPointToAabb(bx, bz, hw, hd));
  for (const [cx, cz] of [
    [-hw, -hd],
    [hw, -hd],
    [hw, hd],
    [-hw, hd],
  ] as const) {
    best = Math.min(best, distPointToSeg(cx, cz, ax, az, bx, bz));
  }
  return best;
};

/** The physical contact rectangle can be offset from the emitted model origin. */
export const contactBox = (
  pose: Pick<PlacementBox, 'position' | 'facingDeg'>,
  geometry: PlacementGeometry,
): PlacementBox => ({
  position: placementWorldPoint(pose, geometry.pivot),
  footprint: geometry.footprint,
  facingDeg: pose.facingDeg,
});

export const placementPartBox = (
  pose: Pick<PlacementBox, 'position' | 'facingDeg'>,
  part: PlacementPart,
): PlacementBox => ({
  position: placementWorldPoint(pose, part.center),
  footprint: part.footprint,
  facingDeg: pose.facingDeg,
});

export const distantBuilding = (p: WorldCompiledPlacement, ref?: WorldStructureRef) => {
  const proxy = ref?.distantProxy;
  const [x, z] = proxy?.offset ?? [0, 0];
  const position = placementWorldPoint(p, [x, 0, z]);
  const bounds = placementBounds({
    position,
    facingDeg: p.facingDeg,
    footprint: proxy?.footprint ?? p.footprint,
  });
  return {
    bounds,
    topY: p.position[1] + (proxy?.height ?? ref?.size[1] ?? 10),
    surface: proxy?.surface,
  };
};

export const indexPlacementBounds = <T extends { readonly placement: PlacementBox }>(
  entries: Iterable<T>,
  margin: number,
) => {
  const index = new WorldBoundsIndex<T>();
  const pad = margin + 1e-9;
  for (const entry of entries) {
    const p = entry.placement;
    index.add(
      placementBounds({ ...p, footprint: [p.footprint[0] + pad * 2, p.footprint[1] + pad * 2] }),
      entry,
    );
  }
  return index.query.bind(index);
};

export const indexPlacements = <T extends { readonly placement: PlacementBox }>(
  entries: Iterable<T>,
  margin: number,
) => {
  const query = indexPlacementBounds(entries, margin);
  return (x: number, z: number): T | undefined => {
    for (const { value } of query(radiusBounds(x, z, 0))) {
      if (isPointInPlacement(value.placement, x, z, margin)) return value;
    }
    return undefined;
  };
};

export const placedBox = (placement: WorldCompiledPlacement, { from, to }: FrameBox) => {
  const a = placementWorldPoint(placement, from);
  const b = placementWorldPoint(placement, to);
  return {
    min: [Math.min(a[0], b[0]), a[1], Math.min(a[2], b[2])] as Vec3,
    max: [Math.max(a[0], b[0]), b[1], Math.max(a[2], b[2])] as Vec3,
  };
};

export const placedLightEnclosure = (
  placement: WorldCompiledPlacement,
  box: FrameBox,
): WorldLightEnclosure => {
  const { min, max } = placedBox(placement, box);
  return {
    min: [round2(min[0]), round2(min[1]), round2(min[2])],
    max: [round2(max[0]), round2(max[1]), round2(max[2])],
  };
};

import type { WorldCompiledPlacement } from './contract';

type PlacementBox = Pick<WorldCompiledPlacement, 'position' | 'facingDeg' | 'footprint'>;
type Xz = readonly [number, number];

const yawOf = (p: PlacementBox): readonly [number, number] => {
  const rad = (p.facingDeg * Math.PI) / 180;
  return [Math.cos(rad), Math.sin(rad)];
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
  const [lx, lz] = toLocal(p, wx, wz);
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
  const [c, s] = yawOf(p);
  const hw = p.footprint[0] * 0.5;
  const hd = p.footprint[1] * 0.5;
  return (
    [
      [-hw, -hd],
      [hw, -hd],
      [hw, hd],
      [-hw, hd],
    ] as const
  ).map(([lx, lz]) => [p.position[0] + c * lx + s * lz, p.position[2] - s * lx + c * lz] as const);
};

const projectRange = (corners: readonly Xz[], axis: Xz): readonly [number, number] => {
  let lo = Infinity;
  let hi = -Infinity;
  for (const [x, z] of corners) {
    const d = x * axis[0] + z * axis[1];
    lo = Math.min(lo, d);
    hi = Math.max(hi, d);
  }
  return [lo, hi];
};

const EDGE_EPS = 1e-6;

/** Separating-axis test: true when two oriented footprints share interior area. */
export const placementsOverlap = (a: PlacementBox, b: PlacementBox): boolean => {
  const ca = placementCorners(a);
  const cb = placementCorners(b);
  const axes: Xz[] = [];
  for (const p of [a, b]) {
    const [c, s] = yawOf(p);
    axes.push([c, -s], [s, c]);
  }
  for (const axis of axes) {
    const [aLo, aHi] = projectRange(ca, axis);
    const [bLo, bHi] = projectRange(cb, axis);
    if (aHi <= bLo + EDGE_EPS || bHi <= aLo + EDGE_EPS) return false;
  }
  return true;
};

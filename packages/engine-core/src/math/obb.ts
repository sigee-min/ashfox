import type { Vec3 } from '../model/identity';
import { canonicalRotatePoint } from '../model/transform';
import { add3, length3, mul3, normalize3, sub3 } from './vec3';

/** Single link in a parent-ordered model-space transform chain (child first, root last). */
export interface TransformLink {
  readonly origin: Vec3;
  readonly rotation: Vec3;
  readonly scale?: Vec3;
}

/** Minimal oriented bounding box basis shared by AO and model audit consumers. */
export interface ObbBasis {
  readonly center: Vec3;
  readonly half: Vec3;
  readonly ax: Vec3;
  readonly ay: Vec3;
  readonly az: Vec3;
  readonly aabbMin: Vec3;
  readonly aabbMax: Vec3;
}

const ZERO_VEC: Vec3 = [0, 0, 0];

/** Transform a local point (relative to the first link's pivot) into model space. */
export const transformPointByChain = (localPoint: Vec3, chain: readonly TransformLink[]): Vec3 => {
  let point = localPoint;
  for (let i = 0; i < chain.length; i += 1) {
    const owner = chain[i]!;
    const parent = chain[i + 1];
    const scaled = owner.scale ? mul3(point, owner.scale) : point;
    point = add3(
      canonicalRotatePoint(scaled, owner.rotation),
      sub3(owner.origin, parent ? parent.origin : ZERO_VEC),
    );
  }
  return point;
};

/** Rotate a direction vector through a parent-ordered transform chain. */
export const rotateDirByChain = (dir: Vec3, chain: readonly TransformLink[]): Vec3 => {
  let vec = dir;
  for (let i = 0; i < chain.length; i += 1) {
    vec = canonicalRotatePoint(vec, chain[i]!.rotation);
  }
  return vec;
};

/** Local axis-aligned bounds `[from, to]` of a cylinder primitive along `axis`. */
export const cylinderLocalBounds = (
  origin: Vec3,
  radius: number,
  radiusTop: number,
  height: number,
  axis: 'x' | 'y' | 'z',
): readonly [Vec3, Vec3] => {
  const r = Math.max(radius, radiusTop);
  if (axis === 'y') {
    return [
      [origin[0] - r, origin[1], origin[2] - r],
      [origin[0] + r, origin[1] + height, origin[2] + r],
    ];
  }
  if (axis === 'x') {
    return [
      [origin[0], origin[1] - r, origin[2] - r],
      [origin[0] + height, origin[1] + r, origin[2] + r],
    ];
  }
  return [
    [origin[0] - r, origin[1] - r, origin[2]],
    [origin[0] + r, origin[1] + r, origin[2] + height],
  ];
};

/** Axis-aligned world bounds of an OBB given center, unit axes, and half-extents. */
export const worldAabbFromBasis = (
  center: Vec3,
  ax: Vec3,
  ay: Vec3,
  az: Vec3,
  half: Vec3,
): Readonly<{ readonly aabbMin: Vec3; readonly aabbMax: Vec3 }> => {
  const ext0 = Math.abs(ax[0]) * half[0] + Math.abs(ay[0]) * half[1] + Math.abs(az[0]) * half[2];
  const ext1 = Math.abs(ax[1]) * half[0] + Math.abs(ay[1]) * half[1] + Math.abs(az[1]) * half[2];
  const ext2 = Math.abs(ax[2]) * half[0] + Math.abs(ay[2]) * half[1] + Math.abs(az[2]) * half[2];
  return {
    aabbMin: [center[0] - ext0, center[1] - ext1, center[2] - ext2],
    aabbMax: [center[0] + ext0, center[1] + ext1, center[2] + ext2],
  };
};

/** Corners and axis-aligned bounds of the box spanned from `p000` by edge vectors `vx`, `vy`, `vz`. */
const obbCornersAndBounds = (p000: Vec3, vx: Vec3, vy: Vec3, vz: Vec3) => {
  const corners: Vec3[] = [];
  const aabbMin: [number, number, number] = [Infinity, Infinity, Infinity];
  const aabbMax: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < 8; i += 1) {
    const sx = (i >> 2) & 1;
    const sy = (i >> 1) & 1;
    const sz = i & 1;
    const c: Vec3 = [
      p000[0] + sx * vx[0] + sy * vy[0] + sz * vz[0],
      p000[1] + sx * vx[1] + sy * vy[1] + sz * vz[1],
      p000[2] + sx * vx[2] + sy * vy[2] + sz * vz[2],
    ];
    corners.push(c);
    for (let k = 0; k < 3; k += 1) {
      if (c[k]! < aabbMin[k]!) aabbMin[k] = c[k]!;
      if (c[k]! > aabbMax[k]!) aabbMax[k] = c[k]!;
    }
  }
  return { corners, aabbMin, aabbMax };
};

/** Compute full OBB basis, corners, AABB, and volume from four basis corner points. */
export const obbBasisFromPoints = (p000: Vec3, p100: Vec3, p010: Vec3, p001: Vec3) => {
  const vx = sub3(p100, p000);
  const vy = sub3(p010, p000);
  const vz = sub3(p001, p000);
  const half: Vec3 = [length3(vx) * 0.5, length3(vy) * 0.5, length3(vz) * 0.5];
  const center: Vec3 = [
    p000[0] + (vx[0] + vy[0] + vz[0]) * 0.5,
    p000[1] + (vx[1] + vy[1] + vz[1]) * 0.5,
    p000[2] + (vx[2] + vy[2] + vz[2]) * 0.5,
  ];
  return {
    center,
    half,
    ax: normalize3(vx),
    ay: normalize3(vy),
    az: normalize3(vz),
    ...obbCornersAndBounds(p000, vx, vy, vz),
    volume: Math.max(0, half[0] * half[1] * half[2] * 8),
  };
};

/** Shortest Euclidean distance from point `(px, py, pz)` to an OBB, or `Infinity` beyond `radius`. */
export const distanceToObb = (
  px: number,
  py: number,
  pz: number,
  obb: ObbBasis,
  radius: number,
): number => {
  if (
    px < obb.aabbMin[0] - radius ||
    px > obb.aabbMax[0] + radius ||
    py < obb.aabbMin[1] - radius ||
    py > obb.aabbMax[1] + radius ||
    pz < obb.aabbMin[2] - radius ||
    pz > obb.aabbMax[2] + radius
  ) {
    return Infinity;
  }
  const dx0 = px - obb.center[0];
  const dy0 = py - obb.center[1];
  const dz0 = pz - obb.center[2];
  const dx = Math.max(
    0,
    Math.abs(dx0 * obb.ax[0] + dy0 * obb.ax[1] + dz0 * obb.ax[2]) - obb.half[0],
  );
  const dy = Math.max(
    0,
    Math.abs(dx0 * obb.ay[0] + dy0 * obb.ay[1] + dz0 * obb.ay[2]) - obb.half[1],
  );
  const dz = Math.max(
    0,
    Math.abs(dx0 * obb.az[0] + dy0 * obb.az[1] + dz0 * obb.az[2]) - obb.half[2],
  );
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
};

/** Return true when two OBB AABBs are strictly separated beyond `margin` on any axis. */
export const aabbDisjoint = (a: ObbBasis, b: ObbBasis, margin = 0): boolean =>
  a.aabbMax[0] + margin < b.aabbMin[0] ||
  b.aabbMax[0] + margin < a.aabbMin[0] ||
  a.aabbMax[1] + margin < b.aabbMin[1] ||
  b.aabbMax[1] + margin < a.aabbMin[1] ||
  a.aabbMax[2] + margin < b.aabbMin[2] ||
  b.aabbMax[2] + margin < a.aabbMin[2];

/** Max signed axis excess of `(px, py, pz)` outside `obb` (negative strictly inside). */
export const obbPointMargin = (px: number, py: number, pz: number, obb: ObbBasis): number => {
  const dx = px - obb.center[0];
  const dy = py - obb.center[1];
  const dz = pz - obb.center[2];
  return Math.max(
    Math.abs(dx * obb.ax[0] + dy * obb.ax[1] + dz * obb.ax[2]) - obb.half[0],
    Math.abs(dx * obb.ay[0] + dy * obb.ay[1] + dz * obb.ay[2]) - obb.half[1],
    Math.abs(dx * obb.az[0] + dy * obb.az[1] + dz * obb.az[2]) - obb.half[2],
  );
};

/** Return the closest point on an OBB to `p` in world space. */
export const closestPointOnObb = (p: Vec3, obb: ObbBasis): Vec3 => {
  const dx = p[0] - obb.center[0];
  const dy = p[1] - obb.center[1];
  const dz = p[2] - obb.center[2];
  const clamp = (ax: Vec3, half: number): number =>
    Math.max(-half, Math.min(half, dx * ax[0] + dy * ax[1] + dz * ax[2]));
  const cx = clamp(obb.ax, obb.half[0]);
  const cy = clamp(obb.ay, obb.half[1]);
  const cz = clamp(obb.az, obb.half[2]);
  return [
    obb.center[0] + cx * obb.ax[0] + cy * obb.ay[0] + cz * obb.az[0],
    obb.center[1] + cx * obb.ax[1] + cy * obb.ay[1] + cz * obb.az[1],
    obb.center[2] + cx * obb.ax[2] + cy * obb.ay[2] + cz * obb.az[2],
  ];
};

/** Find the closest OBB to `point` in world space. */
export const nearestObb = <T extends ObbBasis>(
  point: Vec3,
  obbs: readonly T[],
): { readonly obb: T; readonly dist: number } | undefined => {
  let best: { readonly obb: T; readonly dist: number } | undefined;
  for (const obb of obbs) {
    const dist = distanceToObb(point[0], point[1], point[2], obb, best ? best.dist : Infinity);
    if (!best || dist < best.dist) best = { obb, dist };
  }
  return best;
};

/** Axis-aligned world bounds enclosing every OBB in `obbs` (or `[0, emptyMax]` when empty). */
export const unionObbBounds = (
  obbs: readonly ObbBasis[],
  emptyMax: Vec3 = ZERO_VEC,
): Readonly<{ readonly min: Vec3; readonly max: Vec3 }> => {
  if (obbs.length === 0) return { min: ZERO_VEC, max: emptyMax };
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const obb of obbs) {
    for (let i = 0; i < 3; i += 1) {
      if (obb.aabbMin[i]! < min[i]!) min[i] = obb.aabbMin[i]!;
      if (obb.aabbMax[i]! > max[i]!) max[i] = obb.aabbMax[i]!;
    }
  }
  return { min, max };
};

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
export const obbCornersAndBounds = (p000: Vec3, vx: Vec3, vy: Vec3, vz: Vec3) => {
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

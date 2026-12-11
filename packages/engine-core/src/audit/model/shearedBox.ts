import type { Vec3 } from '../../model/identity';
import type { AuditObb } from './primObb';

const obbRadiusScalar = (
  obb: AuditObb,
  ax: number,
  ay: number,
  az: number,
  margin: number,
): number =>
  (obb.half[0] + margin) * Math.abs(obb.ax[0] * ax + obb.ax[1] * ay + obb.ax[2] * az) +
  (obb.half[1] + margin) * Math.abs(obb.ay[0] * ax + obb.ay[1] * ay + obb.ay[2] * az) +
  (obb.half[2] + margin) * Math.abs(obb.az[0] * ax + obb.az[1] * ay + obb.az[2] * az);

const isSeparatingAxisScalar = (
  a: AuditObb,
  b: AuditObb,
  dx: number,
  dy: number,
  dz: number,
  pad: number,
  ax: number,
  ay: number,
  az: number,
): boolean => {
  if (ax * ax + ay * ay + az * az < 1e-12) return false;
  const ra = obbRadiusScalar(a, ax, ay, az, pad);
  const rb = obbRadiusScalar(b, ax, ay, az, pad);
  return Math.abs(dx * ax + dy * ay + dz * az) > ra + rb;
};

const obbAxisVec = (obb: AuditObb, index: number): Vec3 =>
  index === 0 ? obb.ax : index === 1 ? obb.ay : obb.az;

/** Unnormalized face normal of a (possibly sheared) affine box: cross product of the two face edge directions. */
const obbFaceNormal = (obb: AuditObb, index: number): Vec3 => {
  const u = obbAxisVec(obb, (index + 1) % 3);
  const v = obbAxisVec(obb, (index + 2) % 3);
  return [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
};

const hasCrossSeparatingAxis = (
  a: AuditObb,
  b: AuditObb,
  dx: number,
  dy: number,
  dz: number,
  pad: number,
): boolean => {
  for (let i = 0; i < 3; i += 1) {
    const u = obbAxisVec(a, i);
    for (let j = 0; j < 3; j += 1) {
      const v = obbAxisVec(b, j);
      const cx = u[1] * v[2] - u[2] * v[1];
      const cy = u[2] * v[0] - u[0] * v[2];
      const cz = u[0] * v[1] - u[1] * v[0];
      if (isSeparatingAxisScalar(a, b, dx, dy, dz, pad, cx, cy, cz)) return true;
    }
  }
  return false;
};

const axisOverlapDepth = (
  a: AuditObb,
  b: AuditObb,
  dx: number,
  dy: number,
  dz: number,
  ax: number,
  ay: number,
  az: number,
): number | null => {
  const lenSq = ax * ax + ay * ay + az * az;
  if (lenSq < 1e-12) return null;
  const invLen = 1 / Math.sqrt(lenSq);
  const nx = ax * invLen;
  const ny = ay * invLen;
  const nz = az * invLen;
  const ra = obbRadiusScalar(a, nx, ny, nz, 0);
  const rb = obbRadiusScalar(b, nx, ny, nz, 0);
  return ra + rb - Math.abs(dx * nx + dy * ny + dz * nz);
};

const minAxisOverlap = (
  a: AuditObb,
  b: AuditObb,
  dx: number,
  dy: number,
  dz: number,
  ax: number,
  ay: number,
  az: number,
  best: number,
): number => {
  const depth = axisOverlapDepth(a, b, dx, dy, dz, ax, ay, az);
  if (depth === null) return best;
  return depth < best ? depth : best;
};

const minPrimaryOverlap = (
  a: AuditObb,
  b: AuditObb,
  dx: number,
  dy: number,
  dz: number,
): number => {
  let best = Infinity;
  for (let i = 0; i < 3; i += 1) {
    const na = obbFaceNormal(a, i);
    best = minAxisOverlap(a, b, dx, dy, dz, na[0], na[1], na[2], best);
    if (best <= 0) return 0;
    const nb = obbFaceNormal(b, i);
    best = minAxisOverlap(a, b, dx, dy, dz, nb[0], nb[1], nb[2], best);
    if (best <= 0) return 0;
  }
  return best;
};

/** Exact 15-axis SAT penetration depth between two affine boxes (parallelepipeds) in world units (0 when separated). */
export const obbPenetrationDepth = (a: AuditObb, b: AuditObb): number => {
  if (
    a.aabbMax[0] <= b.aabbMin[0] ||
    b.aabbMax[0] <= a.aabbMin[0] ||
    a.aabbMax[1] <= b.aabbMin[1] ||
    b.aabbMax[1] <= a.aabbMin[1] ||
    a.aabbMax[2] <= b.aabbMin[2] ||
    b.aabbMax[2] <= a.aabbMin[2]
  ) {
    return 0;
  }
  const dx = b.center[0] - a.center[0];
  const dy = b.center[1] - a.center[1];
  const dz = b.center[2] - a.center[2];
  let minOverlap = minPrimaryOverlap(a, b, dx, dy, dz);
  if (minOverlap <= 0) return 0;
  for (let i = 0; i < 3; i += 1) {
    const u = obbAxisVec(a, i);
    for (let j = 0; j < 3; j += 1) {
      const v = obbAxisVec(b, j);
      minOverlap = minAxisOverlap(
        a,
        b,
        dx,
        dy,
        dz,
        u[1] * v[2] - u[2] * v[1],
        u[2] * v[0] - u[0] * v[2],
        u[0] * v[1] - u[1] * v[0],
        minOverlap,
      );
      if (minOverlap <= 0) return 0;
    }
  }
  return Number.isFinite(minOverlap) ? minOverlap : 0;
};

export const obbsTouchWithin = (a: AuditObb, b: AuditObb, margin: number): boolean => {
  if (
    a.aabbMax[0] + margin < b.aabbMin[0] ||
    b.aabbMax[0] + margin < a.aabbMin[0] ||
    a.aabbMax[1] + margin < b.aabbMin[1] ||
    b.aabbMax[1] + margin < a.aabbMin[1] ||
    a.aabbMax[2] + margin < b.aabbMin[2] ||
    b.aabbMax[2] + margin < a.aabbMin[2]
  ) {
    return false;
  }
  const pad = margin * 0.5;
  const dx = b.center[0] - a.center[0];
  const dy = b.center[1] - a.center[1];
  const dz = b.center[2] - a.center[2];
  for (let i = 0; i < 3; i += 1) {
    const na = obbFaceNormal(a, i);
    if (isSeparatingAxisScalar(a, b, dx, dy, dz, pad, na[0], na[1], na[2])) return false;
    const nb = obbFaceNormal(b, i);
    if (isSeparatingAxisScalar(a, b, dx, dy, dz, pad, nb[0], nb[1], nb[2])) return false;
  }
  return !hasCrossSeparatingAxis(a, b, dx, dy, dz, pad);
};

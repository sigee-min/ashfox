import type { Vec3 } from '../../model/identity';
import type { AuditObb } from './geometry';

/** Return the closest point on an OBB to `p` in world space. */
export const closestPointOnObb = (p: Vec3, obb: AuditObb): Vec3 => {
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

/** Compute Euclidean distance from world point `p` to an OBB. */
const pointDistanceToObb = (p: Vec3, obb: AuditObb): number => {
  const dx = p[0] - obb.center[0];
  const dy = p[1] - obb.center[1];
  const dz = p[2] - obb.center[2];
  const ox = Math.max(0, Math.abs(dx * obb.ax[0] + dy * obb.ax[1] + dz * obb.ax[2]) - obb.half[0]);
  const oy = Math.max(0, Math.abs(dx * obb.ay[0] + dy * obb.ay[1] + dz * obb.ay[2]) - obb.half[1]);
  const oz = Math.max(0, Math.abs(dx * obb.az[0] + dy * obb.az[1] + dz * obb.az[2]) - obb.half[2]);
  return Math.hypot(ox, oy, oz);
};

/** Return true when `boneId` equals or descends from `ownerId` in `boneParents`. */
export const boneIsOrDescendsFrom = (
  boneId: string | null,
  ownerId: string,
  boneParents?: ReadonlyMap<string, string | null>,
): boolean => {
  const visited = new Set<string>();
  for (let cur = boneId; cur !== null; cur = boneParents?.get(cur) ?? null) {
    if (cur === ownerId) return true;
    if (visited.has(cur)) break;
    visited.add(cur);
  }
  return false;
};

/** Return true when `boneId` equals or descends from any bone in `owners`. */
export const boneOwnedByAny = (
  boneId: string | null,
  owners: Iterable<string>,
  boneParents?: ReadonlyMap<string, string | null>,
): boolean => {
  for (const id of owners) {
    if (boneIsOrDescendsFrom(boneId, id, boneParents)) return true;
  }
  return false;
};

/** Find the closest OBB to `point` in world space. */
export const nearestObb = (
  point: Vec3,
  obbs: readonly AuditObb[],
): { readonly obb: AuditObb; readonly dist: number } | undefined => {
  let best: { readonly obb: AuditObb; readonly dist: number } | undefined;
  for (const obb of obbs) {
    const dist = pointDistanceToObb(point, obb);
    if (!best || dist < best.dist) best = { obb, dist };
  }
  return best;
};

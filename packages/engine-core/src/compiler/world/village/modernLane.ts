import type { WorldCompiledLane } from '../contract';
import type { Xz } from './contract';
import type { UrbanIntersection } from './paving';
import { blockCentre, type PropPose } from './propSite';

/** Lane sampling and kerb posing shared by the `modern_urban` street dressing passes. */

export const dirDeg = (dx: number, dz: number): number =>
  ((Math.atan2(dx, dz) * 180) / Math.PI + 360) % 360;

export const nearIntersection = (
  wx: number,
  wz: number,
  intersections: readonly UrbanIntersection[],
  padM: number,
): boolean =>
  intersections.some(
    (ix) => Math.hypot(wx - ix.node.pos[0], wz - ix.node.pos[1]) <= ix.boxHalf + padM,
  );

/** Avenues and ring roads carry the boulevard dressing; everything else is a side street. */
export const isArterialLane = (lane: WorldCompiledLane): boolean =>
  lane.targetAlias === undefined && (lane.rank === 'avenue' || lane.rank === 'ring');

export const isSecondaryOrAlley = (lane: WorldCompiledLane): boolean =>
  lane.targetAlias === undefined && !isArterialLane(lane);

export interface LaneSample {
  readonly at: Xz;
  readonly dir: Xz;
  readonly dist: number;
  readonly totalLen: number;
}

export const sampleLanePoints = (lane: WorldCompiledLane, stepM: number): readonly LaneSample[] => {
  let totalLen = 0;
  for (let i = 1; i < lane.points.length; i += 1) {
    const [a, b] = [lane.points[i - 1]!, lane.points[i]!];
    totalLen += Math.hypot(b[0] - a[0], b[2] - a[2]);
  }
  if (totalLen < stepM * 0.6) return [];
  const out: LaneSample[] = [];
  let acc = 0;
  let nextAt = stepM * 0.5;
  for (let i = 1; i < lane.points.length; i += 1) {
    const [a, b] = [lane.points[i - 1]!, lane.points[i]!];
    const [vx, vz] = [b[0] - a[0], b[2] - a[2]];
    const segLen = Math.hypot(vx, vz);
    if (segLen < 1e-4) continue;
    const dir: Xz = [vx / segLen, vz / segLen];
    while (nextAt <= acc + segLen) {
      const t = (nextAt - acc) / segLen;
      out.push({ at: [a[0] + vx * t, a[2] + vz * t], dir, dist: nextAt, totalLen });
      nextAt += stepM;
    }
    acc += segLen;
  }
  return out;
};

export const curbPoses = (
  sample: LaneSample,
  laneWidth: number,
  halfDepth: number,
  side: 1 | -1,
  faceAlong = false,
): readonly PropPose[] => {
  const [ux, uz] = sample.dir;
  const [px, pz] = [-uz, ux];
  const base = laneWidth * 0.5 + 0.18 + halfDepth;
  const facingDeg = faceAlong ? dirDeg(ux, uz) : dirDeg(-px * side, -pz * side);
  return [base, base + 0.35, base + 0.75, base + 1.15].map((off) => ({
    at: [sample.at[0] + px * off * side, sample.at[1] + pz * off * side] as const,
    facingDeg,
  }));
};

/** Crown reach kept clear of each `modern_streetlight` head and its neighbours' facades. */
export const STREET_CROWN_M = 2.5;

/** Snapped street-tree spots whose crown clears every lamp; the check runs on the planted point. */
export const streetTreeSpots = (poses: readonly PropPose[], lamps: readonly Xz[]): readonly Xz[] =>
  poses
    .map((p) => blockCentre(p.at))
    .filter(([x, z]) => lamps.every(([lx, lz]) => Math.hypot(lx - x, lz - z) >= STREET_CROWN_M));

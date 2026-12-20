import type { WorldCompiledLane } from '../contract';
import type { Xz } from './contract';
import { type PropPose } from './propSite';
import { TREE_SCALE_TIERS } from '../treeCatalog';

/** Lane sampling and kerb posing shared by the `street-furnished` street dressing passes. */

export const dirDeg = (dx: number, dz: number): number =>
  ((Math.atan2(dx, dz) * 180) / Math.PI + 360) % 360;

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
export const STREET_CROWN_M = TREE_SCALE_TIERS.street.maxSpreadM / 2;

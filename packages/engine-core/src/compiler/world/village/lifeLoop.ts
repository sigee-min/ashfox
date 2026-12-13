import type { Vec3 } from '../../../model/identity';
import type { WorldVillageProp } from '../contract';
import type { Xz } from './contract';
import type { WorldLifeActivity, WorldLifeLoop, WorldLifeStop } from './lifeTypes';
import type { WorldTimeStage } from '../../../../../../packages/library/sdk/spec/worldManifest';
import { isWorldPropAsset, propSpecOf } from './propCatalog';
import type { VillageWalk } from './walkGrid';

/** A cell where something is done. */
export interface LifeSpot {
  readonly cell: number;
  readonly activity: WorldLifeActivity;
  readonly facingDeg: number;
  readonly dwellS: number;
  readonly seat?: Vec3;
}

/** Whole-degree heading from one point to another, 0 along +Z. */
export const headingDeg = ([ax, az]: Xz, [bx, bz]: Xz): number =>
  (Math.round((Math.atan2(bx - ax, bz - az) * 180) / Math.PI) + 360) % 360;

/** Local sides of a prop in the order people prefer to stand at it. */
type PropSide = 'front' | 'left' | 'right' | 'back';

const SIDE_DIR: Readonly<Record<PropSide, Xz>> = {
  front: [0, 1],
  left: [-1, 0],
  right: [1, 0],
  back: [0, -1],
};
const STAND_OFF_M = [0.55, 0.9, 1.3] as const;

/** Open cells beside a prop, in side order. */
export const cellsBeside = (
  walk: VillageWalk,
  prop: WorldVillageProp,
  sides: readonly PropSide[],
): readonly number[] => {
  if (!isWorldPropAsset(prop.asset)) return [];
  const { half } = propSpecOf(prop.asset);
  const rad = (prop.facingDeg * Math.PI) / 180;
  const [c, s] = [Math.cos(rad), Math.sin(rad)];
  return sides.flatMap((side) => {
    const [dx, dz] = SIDE_DIR[side];
    for (const off of STAND_OFF_M) {
      const [x, z] = [dx * (half[0] + off), dz * (half[1] + off)];
      const cell = walk.cellAt(prop.position[0] + c * x + s * z, prop.position[2] - s * x + c * z);
      if (walk.isOpen(cell)) return [cell];
    }
    return [];
  });
};

/** Drops points a straight level stride passes over anyway; stops always keep theirs. */
const isPassedStraight = (a: Vec3, b: Vec3, c: Vec3): boolean =>
  b[0] - a[0] === c[0] - b[0] && b[2] - a[2] === c[2] - b[2] && a[1] === b[1] && b[1] === c[1];

/**
 * Walks from `home` through each spot and back along real ground. A spot that cannot be reached is
 * left out; a walk with nowhere to go is no walk. `within` fences the whole walk in.
 */
export const traceLoop = (
  walk: VillageWalk,
  stages: readonly WorldTimeStage[],
  home: LifeSpot,
  spots: readonly LifeSpot[],
  within?: ReadonlySet<number>,
): WorldLifeLoop | null => {
  const cells: number[] = [home.cell];
  const stopAt = new Map<number, LifeSpot>([[0, home]]);
  for (const spot of spots) {
    if (spot.cell === home.cell) continue;
    const leg = walk.pathTo(cells[cells.length - 1]!, spot.cell, within);
    if (!leg) continue;
    cells.push(...leg.slice(1));
    stopAt.set(cells.length - 1, spot);
  }
  if (cells.length === 1) return null;
  const back = walk.pathTo(cells[cells.length - 1]!, home.cell, within);
  if (!back) return null;
  cells.push(...back.slice(1));
  const path = cells.map((c) => walk.pointOf(c));
  const points: Vec3[] = [];
  const stops: WorldLifeStop[] = [];
  path.forEach((p, i) => {
    const spot = stopAt.get(i);
    const [before, after] = [path[i - 1], path[i + 1]];
    if (!spot && before && after && isPassedStraight(before, p, after)) return;
    points.push(p);
    if (!spot) return;
    const { activity, facingDeg, dwellS, seat } = spot;
    stops.push({ at: points.length - 1, activity, facingDeg, dwellS, ...(seat ? { seat } : {}) });
  });
  return { stages, points, stops };
};

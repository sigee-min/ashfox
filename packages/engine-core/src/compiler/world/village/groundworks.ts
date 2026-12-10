import type { WorldCompiledLane } from '../contract';
import type { WorldCompiledRetainingWall, WorldCompiledStaircase } from '../contractCivil';
import { distToPolyline2d } from '../landUse';
import type { Xz } from './contract';

/** Finished ground level at a spot; every groundwork below is cut to it. */
type GroundLevelAt = (x: number, z: number) => number;

/** Lower drops are an ordinary step down; only a taller one needs masonry to hold it. */
const MIN_WALL_DROP_M = 2;
/** A wall stands back this far from a street so a door path never meets masonry. */
const LANE_CLEAR_M = 0.5;

const wallCells = (w: WorldCompiledRetainingWall): readonly Xz[] => {
  const steps = Math.max(1, Math.round(Math.hypot(w.end[0] - w.start[0], w.end[1] - w.start[1])));
  return Array.from({ length: steps + 1 }, (_, i): Xz => {
    const t = i / steps;
    return [
      Math.round(w.start[0] + (w.end[0] - w.start[0]) * t),
      Math.round(w.start[1] + (w.end[1] - w.start[1]) * t),
    ];
  });
};

/** Lowest ground the wall looks down on at one cell. */
const wallFoot = (w: WorldCompiledRetainingWall, [x, z]: Xz, levelAt: GroundLevelAt): number => {
  const alongX = Math.abs(w.end[0] - w.start[0]) >= Math.abs(w.end[1] - w.start[1]);
  const [ox, oz] = alongX ? [0, 1] : [1, 0];
  return Math.min(...[-2, -1, 0, 1, 2].map((d) => levelAt(x + ox * d, z + oz * d)));
};

const isOnLane = (lanes: readonly WorldCompiledLane[], [x, z]: Xz): boolean =>
  lanes.some((l) => distToPolyline2d(x + 0.5, z + 0.5, l.points) < l.width * 0.5 + LANE_CLEAR_M);

const fitWall = (
  w: WorldCompiledRetainingWall,
  lanes: readonly WorldCompiledLane[],
  levelAt: GroundLevelAt,
): readonly WorldCompiledRetainingWall[] => {
  const runs: { start: Xz; end: Xz; bottomY: number }[] = [];
  let open = false;
  for (const cell of wallCells(w)) {
    const foot = wallFoot(w, cell, levelAt);
    const holds = w.topY - foot >= MIN_WALL_DROP_M && !isOnLane(lanes, cell);
    if (holds && open) {
      const run = runs[runs.length - 1]!;
      run.end = cell;
      run.bottomY = Math.min(run.bottomY, foot - 1);
    } else if (holds) {
      runs.push({ start: cell, end: cell, bottomY: foot - 1 });
    }
    open = holds;
  }
  return runs.map((run, i) => ({
    ...w,
    ...run,
    id: i === 0 ? w.id : `${w.id}_${i}`,
  }));
};

/**
 * Keeps a planned lot wall only where the finished ground drops away from the lot, and opens it
 * wherever a street or door path passes.
 */
export const fitRetainingWalls = (
  walls: readonly WorldCompiledRetainingWall[],
  lanes: readonly WorldCompiledLane[],
  levelAt: GroundLevelAt,
): readonly WorldCompiledRetainingWall[] => walls.flatMap((w) => fitWall(w, lanes, levelAt));

const isCardinalStep = (a: readonly number[], b: readonly number[]): boolean =>
  (a[0] === b[0]) !== (a[2] === b[2]);

const laneStairs = (
  lane: WorldCompiledLane,
  levelAt: GroundLevelAt,
): readonly WorldCompiledStaircase[] =>
  lane.points.slice(1).flatMap((b, i) => {
    const a = lane.points[i]!;
    const [ha, hb] = [levelAt(a[0], a[2]), levelAt(b[0], b[2])];
    if (ha === hb || !isCardinalStep(a, b)) return [];
    return [
      {
        id: `stair_${lane.id}_${i + 1}`,
        start: [a[0], ha, a[2]] as const,
        end: [b[0], hb, b[2]] as const,
        width: Math.max(2, Math.round(lane.width)),
        stepCount: Math.abs(hb - ha) * 2,
      },
    ];
  });

/** Stone flights on stepped streets, one wherever the finished paving changes level. */
export const traceStaircases = (
  lanes: readonly WorldCompiledLane[],
  levelAt: GroundLevelAt,
): readonly WorldCompiledStaircase[] =>
  lanes.filter((l) => l.isStepped).flatMap((l) => laneStairs(l, levelAt));

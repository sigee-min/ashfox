import { classifyGradeSupport } from '../civilGrade';
import type { WorldCompiledLane } from '../contract';
import type {
  WorldCompiledFortification,
  WorldCompiledRetainingWall,
  WorldCompiledStaircase,
  WorldInfrastructureCollider,
} from '../contractCivil';
import { distToPolyline2d } from '../landUse';
import type { Xz } from './contract';

/** Finished ground level at a spot; every groundwork below is cut to it. */
type GroundLevelAt = (x: number, z: number) => number;

/** Default drop threshold (metres) when a settlement omits `retaining_threshold`. */
const DEFAULT_RETAINING_THRESHOLD_M = 2;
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
  retainingThreshold: number,
): readonly WorldCompiledRetainingWall[] => {
  const runs: { start: Xz; end: Xz; bottomY: number }[] = [];
  let open = false;
  for (const cell of wallCells(w)) {
    const foot = wallFoot(w, cell, levelAt);
    const holds =
      classifyGradeSupport(w.topY - foot, retainingThreshold) === 'retaining' &&
      w.topY > foot &&
      !isOnLane(lanes, cell);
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
 * Keeps a planned lot wall only where the finished ground drops away from the lot strictly beyond
 * `retainingThreshold`, and opens it wherever a street or door path passes.
 */
export const fitRetainingWalls = (
  walls: readonly WorldCompiledRetainingWall[],
  lanes: readonly WorldCompiledLane[],
  levelAt: GroundLevelAt,
  retainingThreshold = DEFAULT_RETAINING_THRESHOLD_M,
): readonly WorldCompiledRetainingWall[] =>
  walls.flatMap((w) => fitWall(w, lanes, levelAt, retainingThreshold));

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

const segCollider = (
  id: string,
  kind: WorldInfrastructureCollider['kind'],
  a: Xz,
  b: Xz,
  botY: number,
  topY: number,
  thickness: number,
): WorldInfrastructureCollider => {
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const len = Math.max(0.5, Math.hypot(dx, dz));
  const halfH = Math.max(0.5, (topY - botY) * 0.5);
  return {
    id,
    kind,
    center: [(a[0] + b[0]) * 0.5, botY + halfH, (a[1] + b[1]) * 0.5],
    halfExtents: [thickness * 0.5, halfH, len * 0.5],
    yawDeg: ((Math.atan2(dx, dz) * 180) / Math.PI + 360) % 360,
  };
};

/** Box colliders for settlement retaining walls, curtain walls, towers and gate lintels. */
export const buildLotColliders = (
  walls: readonly WorldCompiledRetainingWall[],
  fort: WorldCompiledFortification | undefined,
): readonly WorldInfrastructureCollider[] => {
  const out: WorldInfrastructureCollider[] = walls.map((w) =>
    segCollider(`col_${w.id}`, 'retaining_wall', w.start, w.end, w.bottomY, w.topY, w.thickness),
  );
  if (!fort) return out;
  for (const ws of fort.wallSegments) {
    out.push(
      segCollider(`col_${ws.id}`, 'wall', ws.start, ws.end, ws.baseY, ws.topY, ws.thickness),
    );
  }
  for (const t of fort.towers) {
    const halfH = Math.max(1, (t.topY - t.baseY) * 0.5);
    out.push({
      id: `col_${t.id}`,
      kind: 'tower',
      center: [t.pos[0], t.baseY + halfH, t.pos[1]],
      halfExtents: [t.radius, halfH, t.radius],
      yawDeg: 0,
    });
  }
  for (const g of fort.gatehouses) {
    out.push({
      id: `col_${g.id}_lintel`,
      kind: 'gate_lintel',
      center: [g.pos[0], g.baseY + 8.0, g.pos[1]],
      halfExtents: [g.portalWidth * 0.5 + 1.0, 2.5, 2.2],
      yawDeg: g.facingDeg,
    });
  }
  return out;
};

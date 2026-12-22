import { clampPolylineSlopes } from './roadSlope';
import { round2 } from '@ashfox/internal-contracts';
import type { WorldCompiledBridge, WorldCompiledRoad } from './contract';
import { roadSurfaceAt, surfaceIndexOf } from './roadSurface';
import { selectRoadLane, type ResolvedRoadProfile, type RoadTileOverride } from './roadProfile';
import type { RoadBindings } from './biomeProfiles';
import type { ApproachConstraints } from './roadGradePass';
import { projectRoadDecks, findBridgeDeckAt, isInnerBridgeDeck } from './bridgeDeck';

interface ApproachTerrain {
  readonly roadSurface: Uint8Array;
  readonly roadTiles?: Record<number, RoadTileOverride>;
  readonly roadBindings?: RoadBindings;
  readonly lockedPads: Uint8Array;
  readonly tunnelSkip: (x: number, z: number) => boolean;
  readonly floodFloor: Float32Array | undefined;
  readonly heights: Float32Array;
  readonly waterLevel: Float32Array;
  readonly seaLevel: number;
  readonly roadMask: Float32Array;
  readonly gridSize: number;
  readonly size: number;
  readonly riverMask: Float32Array;
}

interface ApproachStampEnv extends ApproachTerrain {
  readonly own: readonly WorldCompiledBridge[];
  readonly surfaceIndex: number;
  readonly profile?: ResolvedRoadProfile;
  readonly bestDist: Map<number, number>;
}

const isSubmergedCell = (env: ApproachStampEnv, idx: number): boolean =>
  env.heights[idx]! <= env.seaLevel ||
  env.waterLevel[idx]! >= env.heights[idx]! + 0.05 ||
  env.riverMask[idx]! > 0.22;

const stampHeight = (env: ApproachStampEnv, idx: number, py: number): void => {
  if (env.lockedPads[idx]) return;
  const wl = env.waterLevel[idx]!;
  const dryFloor = Math.ceil(
    Math.max(env.floodFloor?.[idx] ?? -1e6, env.seaLevel + 0.88, wl > -1e5 ? wl + 0.88 : -1e6),
  );
  // Stagger adjacent half-block transitions so bilinear sampling preserves the
  // mean ramp grade without fractional terrain or a full-width step.
  const phase = ((idx % env.gridSize) + Math.floor(idx / env.gridSize)) % 2 ? 0.25 : -0.25;
  env.heights[idx] = Math.max(Math.round(py + phase), dryFloor);
};

const LIP_MASK = Math.fround(0.88);
const stampCellIfDry = (
  env: ApproachStampEnv,
  idx: number,
  dist: number,
  wx: number,
  wz: number,
  py: number,
  allowLip: boolean,
): void => {
  if (dist >= (env.bestDist.get(idx) ?? Infinity) || isSubmergedCell(env, idx)) return;
  if (allowLip ? isInnerBridgeDeck(env.own, wx, wz) : findBridgeDeckAt(env.own, wx, wz)) return;
  if (env.tunnelSkip(wx, wz)) return;
  env.bestDist.set(idx, dist);
  stampHeight(env, idx, py);
  if (env.roadMask[idx]! < LIP_MASK) {
    env.roadMask[idx] = LIP_MASK;
    env.roadSurface[idx] = env.surfaceIndex;
    const defaultCore = env.roadBindings?.[roadSurfaceAt(env.surfaceIndex).slope.coreTile];
    const core = env.profile
      ? selectRoadLane(env.profile, 0, env.profile.width).surface
      : undefined;
    const override =
      core && core !== defaultCore ? { code: env.surfaceIndex, tile: core } : undefined;
    if (env.roadTiles) {
      if (override) env.roadTiles[idx] = override;
      else if (env.roadTiles[idx]) delete env.roadTiles[idx];
    }
  }
};

const stampApproachCell = (
  env: ApproachStampEnv,
  px: number,
  pz: number,
  py: number,
  rad: number,
  rCells: number,
  allowLip = false,
): void => {
  const half = env.size * 0.5;
  const cellSize = env.size / (env.gridSize - 1);
  const cx = Math.max(0, Math.min(env.gridSize - 1, Math.round((px + half) / cellSize)));
  const cz = Math.max(0, Math.min(env.gridSize - 1, Math.round((pz + half) / cellSize)));
  for (let gz = Math.max(0, cz - rCells); gz <= Math.min(env.gridSize - 1, cz + rCells); gz += 1) {
    const wz = -half + gz * cellSize;
    for (
      let gx = Math.max(0, cx - rCells);
      gx <= Math.min(env.gridSize - 1, cx + rCells);
      gx += 1
    ) {
      const wx = -half + gx * cellSize;
      const d = Math.hypot(wx - px, wz - pz);
      if (d <= rad) stampCellIfDry(env, gz * env.gridSize + gx, d, wx, wz, py, allowLip);
    }
  }
};

const stampBridgeDeckEnds = (env: ApproachStampEnv, width: number): void => {
  const rad = Math.max(2.2, width * 0.5 + 1.0);
  const rCells = Math.ceil(rad / (env.size / (env.gridSize - 1)));
  for (const b of env.own) {
    for (const s of [-1, 1] as const) {
      const bx = b.position[0] + b.direction[0] * b.span * 0.5 * s;
      const bz = b.position[2] + b.direction[1] * b.span * 0.5 * s;
      stampApproachCell(env, bx, bz, s < 0 ? b.deckEnds[0] : b.deckEnds[1], rad, rCells, true);
    }
  }
};

const stampSegmentApproach = (
  env: ApproachStampEnv,
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  rad: number,
  rCells: number,
): void => {
  if (findBridgeDeckAt(env.own, a[0], a[2]) && findBridgeDeckAt(env.own, b[0], b[2])) return;
  const steps = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[2] - a[2]) / 0.5));
  for (let s = 0; s <= steps; s += 1) {
    const t = s / steps;
    const [px, pz] = [a[0] + (b[0] - a[0]) * t, a[2] + (b[2] - a[2]) * t];
    if (!findBridgeDeckAt(env.own, px, pz)) {
      stampApproachCell(env, px, pz, a[1] + (b[1] - a[1]) * t, rad, rCells, false);
    }
  }
};

const stampAbutmentBox = (env: ApproachStampEnv, ax: number, az: number, py: number): void => {
  const half = env.size * 0.5;
  const cellSize = env.size / (env.gridSize - 1);
  const gx0 = Math.max(0, Math.min(env.gridSize - 2, Math.floor((ax + half) / cellSize)));
  const gz0 = Math.max(0, Math.min(env.gridSize - 2, Math.floor((az + half) / cellSize)));

  for (const dz of [0, 1] as const) {
    for (const dx of [0, 1] as const) {
      const idx = (gz0 + dz) * env.gridSize + (gx0 + dx);
      if (
        !isSubmergedCell(env, idx) &&
        !env.tunnelSkip((gx0 + dx) * cellSize - half, (gz0 + dz) * cellSize - half)
      )
        stampHeight(env, idx, py);
    }
  }
};

const stampExactAbutmentLip = (env: ApproachStampEnv): void => {
  for (const b of env.own) {
    for (const sign of [-1, 1] as const) {
      const py = sign < 0 ? b.deckEnds[0] : b.deckEnds[1];
      for (const step of [0, 1] as const) {
        stampAbutmentBox(
          env,
          b.position[0] + sign * b.direction[0] * (b.span * 0.5 + step),
          b.position[2] + sign * b.direction[1] * (b.span * 0.5 + step),
          py,
        );
      }
    }
  }
};

const stampApproachTerrain = (
  env: ApproachStampEnv,
  pts: readonly (readonly [number, number, number])[],
  changed: readonly boolean[],
  width: number,
): void => {
  const rad = Math.max(1.5, width * 0.5);
  const rCells = Math.ceil(rad / (env.size / (env.gridSize - 1)));
  stampBridgeDeckEnds(env, width);
  for (let i = 1; i < pts.length; i += 1) {
    if (changed[i - 1] || changed[i]) stampSegmentApproach(env, pts[i - 1]!, pts[i]!, rad, rCells);
  }
  stampExactAbutmentLip(env);
};

// Fit a ramp from the gate centre before pinning the rest of its level apron.
// This keeps the full approach run available when selecting voxel transitions.
const gradeGateRamp = (
  pts: [number, number, number][],
  locked: boolean[],
  constraints: ApproachConstraints,
  road: WorldCompiledRoad,
  limit: number,
) => {
  const apron: number[] = [];
  const releaseApron = (start: number, step: number) => {
    if (!constraints.locked[start]) return;
    for (let i = start + step; constraints.locked[i] && pts[i]![1] === pts[start]![1]; i += step) {
      apron.push(i);
      locked[i] = false;
    }
  };
  releaseApron(0, 1);
  releaseApron(pts.length - 1, -1);
  clampPolylineSlopes(pts, limit, locked, constraints.floors);
  if (!apron.length) return;
  // Restore every pad, retaining the same rounding margin wherever the anchors permit.
  for (const i of apron) {
    pts[i]![1] = road.points[i]![1];
    locked[i] = true;
  }
  clampPolylineSlopes(pts, limit, locked, constraints.floors);
};

const gradeSingleRoadApproaches = (
  road: WorldCompiledRoad,
  constraints: ApproachConstraints,
  env: ApproachStampEnv,
): WorldCompiledRoad => {
  const { points: pts, locked } = projectRoadDecks(road, env.own, constraints.locked);
  const limit = Math.min(0.24, road.maxSlopeLimit * 0.78);
  gradeGateRamp(pts, locked, constraints, road, limit);
  // Stamp the graded profile before rounding for output. Rounding can move a
  // segment across a voxel midpoint or flag an untouched sample as changed.
  const changed = pts.map((p, i) => p[1] !== road.points[i]![1]);
  stampApproachTerrain(env, pts, changed, road.width);
  for (const [i, p] of pts.entries()) {
    if (constraints.locked[i]) continue;
    const rounded = round2(p[1]);
    p[1] = locked[i] ? rounded : Math.max(rounded, constraints.floors[i]!);
  }
  return { ...road, points: pts };
};

/** Ramps road approaches smoothly onto aligned bridge decks and updates dry road terrain heights. */
export const gradeBridgeApproaches = (
  roads: readonly WorldCompiledRoad[],
  bridges: readonly WorldCompiledBridge[],
  approaches: ReadonlyMap<string, ApproachConstraints>,
  terrain: ApproachTerrain,
): readonly WorldCompiledRoad[] => {
  if (!bridges.length) return roads;
  const byRoad = new Map<string, WorldCompiledBridge[]>();
  for (const bridge of bridges) {
    const group = byRoad.get(bridge.roadName);
    if (group) group.push(bridge);
    else byRoad.set(bridge.roadName, [bridge]);
  }
  return roads.map((road) => {
    if (road.routeKind === 'ferry') return road;
    const own = byRoad.get(road.name);
    if (!own) return road;
    const constraints = approaches.get(road.name);
    if (!constraints) throw new Error(`Missing approach constraints for ${road.name}`);
    return gradeSingleRoadApproaches(road, constraints, {
      ...terrain,
      own,
      surfaceIndex: road.profile ? road.profile.code : surfaceIndexOf(road.surface),
      ...(road.profile ? { profile: road.profile } : {}),
      bestDist: new Map<number, number>(),
    });
  });
};

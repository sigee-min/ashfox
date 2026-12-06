import { round2 } from '@ashfox/internal-contracts';
import type { WorldCompiledBridge, WorldCompiledRoad } from './contract';
import { bridgeDeckHeightAt, findBridgeDeckAt } from './bridgeDeck';

interface ApproachStampEnv {
  readonly own: readonly WorldCompiledBridge[];
  readonly heights: Float32Array;
  readonly waterLevel: Float32Array;
  readonly seaLevel: number;
  readonly roadMask: Float32Array;
  readonly gridSize: number;
  readonly size: number;
  readonly bestDist: Map<number, number>;
  readonly riverMask?: Float32Array;
}

const isSubmergedCell = (env: ApproachStampEnv, idx: number): boolean =>
  env.heights[idx]! <= env.seaLevel ||
  env.waterLevel[idx]! >= env.heights[idx]! + 0.05 ||
  (env.riverMask ? env.riverMask[idx]! > 0.22 : false);

const isInnerBridgeDeck = (own: readonly WorldCompiledBridge[], wx: number, wz: number): boolean =>
  own.some((b) => {
    const [dx, dz] = [wx - b.position[0], wz - b.position[2]];
    const along = Math.abs(dx * b.direction[0] + dz * b.direction[1]);
    const across = Math.abs(-dx * b.direction[1] + dz * b.direction[0]);
    return along < b.span * 0.5 - 1.1 && across <= b.width * 0.5 + 0.5;
  });

const clampApproachSpan = (
  pts: [number, number, number][],
  a: number,
  b: number,
  limit: number,
): void => {
  if (b - a <= 1) return;
  let spanLen = 0;
  for (let i = a + 1; i <= b; i += 1) {
    spanLen += Math.hypot(pts[i]![0] - pts[i - 1]![0], pts[i]![2] - pts[i - 1]![2]);
  }
  const dy = Math.abs(pts[b]![1] - pts[a]![1]);
  const eff = spanLen > 1e-3 ? Math.max(limit, (dy / spanLen) * 1.001) : limit;
  for (let pass = 0; pass < 16; pass += 1) {
    for (let i = a + 1; i < b; i += 1) {
      const [prev, cur] = [pts[i - 1]!, pts[i]!];
      const d = Math.hypot(cur[0] - prev[0], cur[2] - prev[2]) * eff;
      cur[1] = Math.max(prev[1] - d, Math.min(prev[1] + d, cur[1]));
    }
    for (let i = b - 1; i > a; i -= 1) {
      const [next, cur] = [pts[i + 1]!, pts[i]!];
      const d = Math.hypot(cur[0] - next[0], cur[2] - next[2]) * eff;
      cur[1] = Math.max(next[1] - d, Math.min(next[1] + d, cur[1]));
    }
  }
};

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
  env.bestDist.set(idx, dist);
  const wl = env.waterLevel[idx]!;
  const dryFloor = Math.ceil(Math.max(env.seaLevel + 0.88, wl > -1e5 ? wl + 0.88 : -1e6));
  env.heights[idx] = Math.max(Math.round(py), dryFloor);
  if (env.roadMask[idx]! < 0.88) env.roadMask[idx] = 0.88;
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
  const rounded = Math.round(py);
  for (const dz of [0, 1] as const) {
    for (const dx of [0, 1] as const) {
      const idx = (gz0 + dz) * env.gridSize + (gx0 + dx);
      if (!isSubmergedCell(env, idx)) env.heights[idx] = rounded;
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

const gradeSingleRoadApproaches = (
  road: WorldCompiledRoad,
  env: ApproachStampEnv,
): WorldCompiledRoad => {
  const pts: [number, number, number][] = road.points.map((p) => {
    const deck = findBridgeDeckAt(env.own, p[0], p[2]);
    return deck ? [p[0], bridgeDeckHeightAt(deck, p[0], p[2]), p[2]] : [p[0], p[1], p[2]];
  });
  const locked = pts.map(
    (p, i) => i === 0 || i === pts.length - 1 || Boolean(findBridgeDeckAt(env.own, p[0], p[2])),
  );
  const limit = Math.min(0.24, road.maxSlopeLimit * 0.78);
  let a = 0;
  while (a < pts.length - 1) {
    let b = a + 1;
    while (b < pts.length - 1 && !locked[b]) b += 1;
    clampApproachSpan(pts, a, b, limit);
    a = b;
  }
  const changed = pts.map((p, i) => Math.abs(p[1] - road.points[i]![1]) > 0.05);
  stampApproachTerrain(env, pts, changed, road.width);
  return { ...road, points: pts.map((p) => [p[0], round2(p[1]), p[2]] as const) };
};

/** Ramps road approaches smoothly onto aligned bridge decks and updates dry road terrain heights. */
export const gradeBridgeApproaches = (
  roads: readonly WorldCompiledRoad[],
  bridges: readonly WorldCompiledBridge[],
  heights: Float32Array,
  waterLevel: Float32Array,
  seaLevel: number,
  roadMask: Float32Array,
  gridSize: number,
  size: number,
  riverMask?: Float32Array,
): readonly WorldCompiledRoad[] =>
  bridges.length === 0
    ? roads
    : roads.map((road) => {
        if (road.routeKind === 'ferry') return road;
        const own = bridges.filter((b) => b.roadName === road.name);
        if (own.length === 0) return road;
        const env: ApproachStampEnv = {
          own,
          heights,
          waterLevel,
          seaLevel,
          roadMask,
          gridSize,
          size,
          bestDist: new Map<number, number>(),
          ...(riverMask ? { riverMask } : {}),
        };
        return gradeSingleRoadApproaches(road, env);
      });

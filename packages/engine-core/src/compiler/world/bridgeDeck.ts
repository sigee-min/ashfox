import { clamp01, round2 } from '@ashfox/internal-contracts';
import type { WorldCompiledBridge, WorldCompiledRoad } from './contract';

const isSubmergedCell = (
  heights: Float32Array,
  waterLevel: Float32Array,
  seaLevel: number,
  idx: number,
): boolean => heights[idx]! <= seaLevel || waterLevel[idx]! >= heights[idx]! + 0.05;

/** Oriented deck rectangle shared by road grading, nav walkability, crossings, and the deck mesh. */
export interface BridgeDeckFootprint {
  readonly position: readonly [number, number, number];
  readonly direction: readonly [number, number];
  readonly span: number;
  readonly width: number;
}

/**
 * Deck axis authority: the unit chord from the first to the last road point within `span / 2` of
 * the bridge centre (where the road enters and leaves the crossing), or the nearest road segment
 * heading when fewer than two points fall inside.
 */
export const bridgeAxisNear = (
  points: readonly (readonly [number, number, number])[],
  x: number,
  z: number,
  span: number,
): readonly [number, number] => {
  if (points.length < 2) return [1, 0];
  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < points.length; i += 1) {
    const d = Math.hypot(points[i]![0] - x, points[i]![2] - z);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  const halfReach = Math.max(2, span * 0.4);
  let iA = bestIdx;
  while (
    iA > 0 &&
    Math.hypot(
      points[iA - 1]![0] - points[bestIdx]![0],
      points[iA - 1]![2] - points[bestIdx]![2],
    ) <= halfReach
  ) {
    iA -= 1;
  }
  let iB = bestIdx;
  while (
    iB < points.length - 1 &&
    Math.hypot(
      points[iB + 1]![0] - points[bestIdx]![0],
      points[iB + 1]![2] - points[bestIdx]![2],
    ) <= halfReach
  ) {
    iB += 1;
  }
  const a = points[Math.max(0, iA === bestIdx && bestIdx > 0 ? bestIdx - 1 : iA)]!;
  const b =
    points[
      Math.min(points.length - 1, iB === bestIdx && bestIdx < points.length - 1 ? bestIdx + 1 : iB)
    ]!;
  const len = Math.hypot(b[0] - a[0], b[2] - a[2]) || 1;
  return [(b[0] - a[0]) / len, (b[2] - a[2]) / len];
};

/** Returns true when `(wx, wz)` falls inside the oriented bridge deck footprint. */
export const isPointOnBridgeDeck = (b: BridgeDeckFootprint, wx: number, wz: number): boolean => {
  const dx = wx - b.position[0];
  const dz = wz - b.position[2];
  const along = Math.abs(dx * b.direction[0] + dz * b.direction[1]);
  const across = Math.abs(-dx * b.direction[1] + dz * b.direction[0]);
  return along <= b.span * 0.5 && across <= b.width * 0.5;
};

/** Normalized deck parameter: 0 at the `-direction` bank, 1 at the `+direction` bank. */
const bridgeDeckParam = (b: BridgeDeckFootprint, wx: number, wz: number): number =>
  clamp01(
    ((wx - b.position[0]) * b.direction[0] + (wz - b.position[2]) * b.direction[1]) / b.span + 0.5,
  );

/**
 * The single deck surface height authority: a parabola through bank A (`deckEnds[0]`), the
 * mid-span surface (`position[1]`), and bank B (`deckEnds[1]`). Mesh, nav nodes and road
 * polylines all read this, so the deck meets each bank without a ledge.
 */
export const bridgeDeckHeightAt = (b: WorldCompiledBridge, wx: number, wz: number): number => {
  const t = bridgeDeckParam(b, wx, wz);
  const [ya, yb] = b.deckEnds;
  return ya + (yb - ya) * t + (b.position[1] - (ya + yb) * 0.5) * 4 * t * (1 - t);
};

/** Returns the first deck covering `(wx, wz)`, if any. */
export const findBridgeDeckAt = (
  bridges: readonly WorldCompiledBridge[],
  wx: number,
  wz: number,
): WorldCompiledBridge | undefined => bridges.find((b) => isPointOnBridgeDeck(b, wx, wz));

const isTangentAligned = (
  pts: readonly (readonly [number, number, number])[],
  i: number,
  deck: WorldCompiledBridge,
): boolean => {
  const a = pts[Math.max(0, i - 1)]!;
  const b = pts[Math.min(pts.length - 1, i + 1)]!;
  const dx = b[0] - a[0];
  const dz = b[2] - a[2];
  const len = Math.hypot(dx, dz);
  if (len < 1e-4) return true;
  return Math.abs((dx / len) * deck.direction[0] + (dz / len) * deck.direction[1]) >= 0.45;
};

/** Clamps every road polyline point that lies on a deck of that road to that deck's surface profile. */
export const alignRoadsToBridgeDecks = (
  roads: readonly WorldCompiledRoad[],
  bridges: readonly WorldCompiledBridge[],
): readonly WorldCompiledRoad[] =>
  bridges.length === 0
    ? roads
    : roads.map((road) => {
        const own = bridges.filter((b) => b.roadName === road.name);
        return own.length === 0
          ? road
          : {
              ...road,
              points: road.points.map((p, i) => {
                const deck = findBridgeDeckAt(own, p[0], p[2]);
                return deck && isTangentAligned(road.points, i, deck)
                  ? ([p[0], round2(bridgeDeckHeightAt(deck, p[0], p[2])), p[2]] as const)
                  : p;
              }),
            };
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

const isInnerBridgeDeck = (own: readonly WorldCompiledBridge[], wx: number, wz: number): boolean =>
  own.some((b) => {
    const [dx, dz] = [wx - b.position[0], wz - b.position[2]];
    const along = Math.abs(dx * b.direction[0] + dz * b.direction[1]);
    const across = Math.abs(-dx * b.direction[1] + dz * b.direction[0]);
    return along < b.span * 0.5 - 1.1 && across <= b.width * 0.5 + 0.5;
  });

const stampCellIfDry = (
  idx: number,
  dist: number,
  wx: number,
  wz: number,
  py: number,
  own: readonly WorldCompiledBridge[],
  heights: Float32Array,
  waterLevel: Float32Array,
  seaLevel: number,
  roadMask: Float32Array,
  bestDist: Map<number, number>,
  allowLip = false,
): void => {
  if (dist >= (bestDist.get(idx) ?? Infinity)) return;
  if (isSubmergedCell(heights, waterLevel, seaLevel, idx)) return;
  if (allowLip ? isInnerBridgeDeck(own, wx, wz) : findBridgeDeckAt(own, wx, wz)) return;
  bestDist.set(idx, dist);
  const dryFloor = Math.ceil(
    Math.max(seaLevel + 0.88, waterLevel[idx]! > -1e5 ? waterLevel[idx]! + 0.88 : -1e6),
  );
  heights[idx] = Math.max(Math.round(py), dryFloor);
  if (roadMask[idx]! < 0.88) roadMask[idx] = 0.88;
};

const stampApproachCell = (
  px: number,
  pz: number,
  py: number,
  own: readonly WorldCompiledBridge[],
  rad: number,
  rCells: number,
  heights: Float32Array,
  waterLevel: Float32Array,
  seaLevel: number,
  roadMask: Float32Array,
  gridSize: number,
  size: number,
  bestDist: Map<number, number>,
  allowLip = false,
): void => {
  const half = size * 0.5;
  const cellSize = size / (gridSize - 1);
  const cx = Math.max(0, Math.min(gridSize - 1, Math.round((px + half) / cellSize)));
  const cz = Math.max(0, Math.min(gridSize - 1, Math.round((pz + half) / cellSize)));
  for (let gz = Math.max(0, cz - rCells); gz <= Math.min(gridSize - 1, cz + rCells); gz += 1) {
    const wz = -half + gz * cellSize;
    for (let gx = Math.max(0, cx - rCells); gx <= Math.min(gridSize - 1, cx + rCells); gx += 1) {
      const wx = -half + gx * cellSize;
      const d = Math.hypot(wx - px, wz - pz);
      if (d <= rad) {
        stampCellIfDry(
          gz * gridSize + gx,
          d,
          wx,
          wz,
          py,
          own,
          heights,
          waterLevel,
          seaLevel,
          roadMask,
          bestDist,
          allowLip,
        );
      }
    }
  }
};

const markChangedApproachPts = (
  orig: readonly (readonly [number, number, number])[],
  pts: readonly (readonly [number, number, number])[],
): boolean[] => pts.map((p, i) => Math.abs(p[1] - orig[i]![1]) > 0.2);

const stampBridgeDeckEnds = (
  own: readonly WorldCompiledBridge[],
  width: number,
  heights: Float32Array,
  waterLevel: Float32Array,
  seaLevel: number,
  roadMask: Float32Array,
  gridSize: number,
  size: number,
  bestDist: Map<number, number>,
): void => {
  const rad = Math.max(1.8, width * 0.5);
  const rCells = Math.ceil(rad / (size / (gridSize - 1)));
  for (const b of own) {
    for (const s of [-1, 1] as const) {
      const bx = b.position[0] + b.direction[0] * b.span * 0.5 * s;
      const bz = b.position[2] + b.direction[1] * b.span * 0.5 * s;
      const by = s < 0 ? b.deckEnds[0] : b.deckEnds[1];
      stampApproachCell(
        bx,
        bz,
        by,
        own,
        rad,
        rCells,
        heights,
        waterLevel,
        seaLevel,
        roadMask,
        gridSize,
        size,
        bestDist,
        true,
      );
    }
  }
};

const stampApproachTerrain = (
  pts: readonly (readonly [number, number, number])[],
  changed: readonly boolean[],
  own: readonly WorldCompiledBridge[],
  width: number,
  heights: Float32Array,
  waterLevel: Float32Array,
  seaLevel: number,
  roadMask: Float32Array,
  gridSize: number,
  size: number,
): void => {
  const cellSize = size / (gridSize - 1);
  const rad = Math.max(1.5, width * 0.5);
  const rCells = Math.ceil(rad / cellSize);
  const bestDist = new Map<number, number>();
  stampBridgeDeckEnds(
    own,
    width,
    heights,
    waterLevel,
    seaLevel,
    roadMask,
    gridSize,
    size,
    bestDist,
  );
  for (let i = 1; i < pts.length; i += 1) {
    if (!changed[i - 1] && !changed[i]) continue;
    const a = pts[i - 1]!;
    const b = pts[i]!;
    const aDeck = Boolean(findBridgeDeckAt(own, a[0], a[2]));
    const bDeck = Boolean(findBridgeDeckAt(own, b[0], b[2]));
    if (aDeck && bDeck) continue;
    const steps = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[2] - a[2]) / 0.5));
    for (let s = 0; s <= steps; s += 1) {
      const t = s / steps;
      const px = a[0] + (b[0] - a[0]) * t;
      const pz = a[2] + (b[2] - a[2]) * t;
      if (findBridgeDeckAt(own, px, pz)) continue;
      stampApproachCell(
        px,
        pz,
        a[1] + (b[1] - a[1]) * t,
        own,
        rad,
        rCells,
        heights,
        waterLevel,
        seaLevel,
        roadMask,
        gridSize,
        size,
        bestDist,
      );
    }
  }
};

const gradeSingleRoadApproaches = (
  road: WorldCompiledRoad,
  own: readonly WorldCompiledBridge[],
  heights: Float32Array,
  waterLevel: Float32Array,
  seaLevel: number,
  roadMask: Float32Array,
  gridSize: number,
  size: number,
): WorldCompiledRoad => {
  const pts: [number, number, number][] = road.points.map((p) => {
    const deck = findBridgeDeckAt(own, p[0], p[2]);
    return deck ? [p[0], bridgeDeckHeightAt(deck, p[0], p[2]), p[2]] : [p[0], p[1], p[2]];
  });
  const locked = pts.map(
    (p, i) => i === 0 || i === pts.length - 1 || Boolean(findBridgeDeckAt(own, p[0], p[2])),
  );
  const limit = Math.min(0.28, road.maxSlopeLimit * 0.8);
  let a = 0;
  while (a < pts.length - 1) {
    let b = a + 1;
    while (b < pts.length - 1 && !locked[b]) b += 1;
    clampApproachSpan(pts, a, b, limit);
    a = b;
  }
  const changed = markChangedApproachPts(road.points, pts);
  stampApproachTerrain(
    pts,
    changed,
    own,
    road.width,
    heights,
    waterLevel,
    seaLevel,
    roadMask,
    gridSize,
    size,
  );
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
): readonly WorldCompiledRoad[] =>
  bridges.length === 0
    ? roads
    : roads.map((road) => {
        if (road.routeKind === 'ferry') return road;
        const own = bridges.filter((b) => b.roadName === road.name);
        return own.length === 0
          ? road
          : gradeSingleRoadApproaches(
              road,
              own,
              heights,
              waterLevel,
              seaLevel,
              roadMask,
              gridSize,
              size,
            );
      });

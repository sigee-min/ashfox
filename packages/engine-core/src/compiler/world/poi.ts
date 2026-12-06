import { round2 } from '@ashfox/internal-contracts';
import type { WorldSourceUnit } from '../../project/world/contract';
import { bridgeAxisNear } from './bridgeDeck';
import type { ResolvedBridgePlan } from './bridgeSynth';
import type { WorldCompiledBridge, WorldCompiledPoi, WorldCompiledRoad } from './contract';
import { sampleGridBilinear, sampleVoxelColumnElevation } from './noise';
import { worldGridIndex } from './walkability';

/** Deck rise above the chord at mid-span for each style (arches hump, girder/timber/ford stay flat). */
const DECK_STYLE_RISE = { arch: 0.9, timber: 0, girder: 0, ford: 0 } as const;
/** Minimum mid-span deck clearance above the channel bed. */
const DECK_BED_CLEARANCE = 1.5;
const FORD_BED_CLEARANCE = 0.35;

const balanceBankEnds = (
  bankA: number,
  bankB: number,
  maxDrop: number,
  minA: number,
  minB: number,
): readonly [number, number] => {
  if (Math.abs(bankA - bankB) <= maxDrop) {
    return [Math.max(bankA, minA), Math.max(bankB, minB)];
  }
  const mid = (bankA + bankB) * 0.5;
  let nextA = Math.round(Math.max(minA, mid - maxDrop * 0.5, Math.min(mid + maxDrop * 0.5, bankA)));
  let nextB = Math.round(Math.max(minB, mid - maxDrop * 0.5, Math.min(mid + maxDrop * 0.5, bankB)));
  if (nextA - nextB > maxDrop) nextB = Math.max(minB, nextA - maxDrop);
  if (nextB - nextA > maxDrop) nextA = Math.max(minA, nextB - maxDrop);
  return [nextA, nextB];
};

const compileSingleBridge = (
  plan: ResolvedBridgePlan,
  heights: Float32Array,
  gridSize: number,
  size: number,
  chunkSize: number,
  maxSlope = 0.35,
  floodFloor?: Float32Array,
): WorldCompiledBridge => {
  const bankPos = (sign: number): readonly [number, number] => [
    plan.at[0] + sign * plan.direction[0] * plan.span * 0.5,
    plan.at[1] + sign * plan.direction[1] * plan.span * 0.5,
  ];
  const [pa, pb] = [bankPos(-1), bankPos(1)];
  const bankElev = (x: number, z: number): number =>
    sampleVoxelColumnElevation(heights, gridSize, size, chunkSize, x, z);
  const bankMin = (x: number, z: number): number => {
    const ff =
      floodFloor?.[worldGridIndex({ gridSize, size, cellSize: size / (gridSize - 1) }, x, z)] ??
      -1e6;
    return ff > -1e5 ? Math.round(ff) : -1e6;
  };
  const maxDrop = Math.max(1, Math.floor(plan.span * Math.min(0.24, maxSlope * 0.72)));
  const [bankA, bankB] = balanceBankEnds(
    bankElev(pa[0], pa[1]),
    bankElev(pb[0], pb[1]),
    maxDrop,
    bankMin(pa[0], pa[1]),
    bankMin(pb[0], pb[1]),
  );
  const bedH = sampleGridBilinear(heights, gridSize, size, plan.at[0], plan.at[1]);
  const clearance = plan.style === 'ford' ? FORD_BED_CLEARANCE : DECK_BED_CLEARANCE;
  const maxPeak = Math.min(bankA, bankB) + plan.span * 0.5 * Math.min(0.32, maxSlope * 0.85);
  const rawMid =
    plan.style === 'girder' || bedH >= Math.min(bankA, bankB) - 0.5
      ? (bankA + bankB) * 0.5
      : Math.max((bankA + bankB) * 0.5, bedH + clearance);
  const deckMidY = Math.min(maxPeak, rawMid + DECK_STYLE_RISE[plan.style]);
  return {
    name: plan.name,
    roadName: plan.onRoad,
    position: [plan.at[0], round2(Math.max((bankA + bankB) * 0.5, deckMidY)), plan.at[1]],
    deckEnds: [bankA, bankB],
    direction: plan.direction,
    span: plan.span,
    width: plan.width,
    style: plan.style,
    ...(plan.auto ? { auto: true } : {}),
  };
};

const stampBridgeEndHeight = (
  heights: Float32Array,
  gridSize: number,
  size: number,
  bx: number,
  bz: number,
  targetY: number,
): void => {
  const half = size * 0.5;
  const cellSize = size / (gridSize - 1);
  const rCells = Math.ceil(2.2 / cellSize);
  const cx = Math.max(0, Math.min(gridSize - 1, Math.round((bx + half) / cellSize)));
  const cz = Math.max(0, Math.min(gridSize - 1, Math.round((bz + half) / cellSize)));
  for (let gz = Math.max(0, cz - rCells); gz <= Math.min(gridSize - 1, cz + rCells); gz += 1) {
    const wz = -half + gz * cellSize;
    for (let gx = Math.max(0, cx - rCells); gx <= Math.min(gridSize - 1, cx + rCells); gx += 1) {
      const wx = -half + gx * cellSize;
      if (Math.hypot(wx - bx, wz - bz) <= 2.2) heights[gz * gridSize + gx] = targetY;
    }
  }
};

const coupleAdjacentBridges = (
  compiled: WorldCompiledBridge[],
  roadByName: ReadonlyMap<string, WorldCompiledRoad>,
  heights: Float32Array,
  gridSize: number,
  size: number,
): WorldCompiledBridge[] => {
  const out = compiled.map((b) => ({
    ...b,
    deckEnds: [b.deckEnds[0], b.deckEnds[1]] as [number, number],
  }));
  for (let i = 1; i < out.length; i += 1) {
    const [prev, cur] = [out[i - 1]!, out[i]!];
    if (prev.roadName !== cur.roadName) continue;
    const pEnd = [
      prev.position[0] + prev.direction[0] * prev.span * 0.5,
      prev.position[2] + prev.direction[1] * prev.span * 0.5,
    ];
    const cStart = [
      cur.position[0] - cur.direction[0] * cur.span * 0.5,
      cur.position[2] - cur.direction[1] * cur.span * 0.5,
    ];
    const gap = Math.hypot(cStart[0]! - pEnd[0]!, cStart[1]! - pEnd[1]!);
    if (gap >= 16) continue;
    const maxS = roadByName.get(cur.roadName)?.maxSlopeLimit ?? 0.35;
    const dropP = Math.max(1, Math.floor(prev.span * Math.min(0.24, maxS * 0.72)));
    const dropC = Math.max(1, Math.floor(cur.span * Math.min(0.24, maxS * 0.72)));
    const mid = Math.round((prev.deckEnds[1] + cur.deckEnds[0]) * 0.5);
    const lowEnd = Math.max(mid - dropC, cur.deckEnds[1] - 1);
    const joinY = Math.min(mid, lowEnd + dropC);
    prev.deckEnds[1] = joinY;
    cur.deckEnds[0] = joinY;
    prev.deckEnds[0] = Math.max(joinY - dropP, Math.min(joinY + dropP, prev.deckEnds[0]));
    cur.deckEnds[1] = lowEnd;
    prev.position = [
      prev.position[0],
      round2(Math.min(prev.position[1], Math.max(prev.deckEnds[0], prev.deckEnds[1]) + 0.9)),
      prev.position[2],
    ];
    cur.position = [
      cur.position[0],
      round2(Math.min(cur.position[1], Math.max(cur.deckEnds[0], cur.deckEnds[1]) + 0.9)),
      cur.position[2],
    ];
    stampBridgeEndHeight(heights, gridSize, size, pEnd[0]!, pEnd[1]!, prev.deckEnds[1]);
    stampBridgeEndHeight(heights, gridSize, size, cStart[0]!, cStart[1]!, cur.deckEnds[0]);
    stampBridgeEndHeight(
      heights,
      gridSize,
      size,
      cur.position[0] + cur.direction[0] * cur.span * 0.5,
      cur.position[2] + cur.direction[1] * cur.span * 0.5,
      cur.deckEnds[1],
    );
  }
  return out;
};

/**
 * Compiles authored + auto-synthesized `bridge` plans on final quantized terrain. Deck ends sit
 * on the exported voxel column tops at each bank so the deck profile meets the road without a ledge.
 */
export const compileExplicitBridges = (
  source: WorldSourceUnit,
  heights: Float32Array,
  roads: readonly WorldCompiledRoad[],
  gridSize: number,
  resolvedPlans?: readonly ResolvedBridgePlan[],
  floodFloor?: Float32Array,
): readonly WorldCompiledBridge[] => {
  const { size, chunkSize } = source.terrain;
  const roadByName = new Map(roads.map((r) => [r.name, r]));
  const plans: readonly ResolvedBridgePlan[] =
    resolvedPlans ??
    source.bridges.map((b) => {
      const road = roadByName.get(b.onRoad);
      return {
        name: b.name,
        onRoad: b.onRoad,
        at: b.at,
        direction: bridgeAxisNear(road?.points ?? [], b.at[0], b.at[1], b.span),
        span: b.span,
        width: b.width ?? road?.width ?? 5,
        style: b.style,
        auto: false,
      };
    });
  return coupleAdjacentBridges(
    plans.map((plan) =>
      compileSingleBridge(
        plan,
        heights,
        gridSize,
        size,
        chunkSize,
        roadByName.get(plan.onRoad)?.maxSlopeLimit,
        floodFloor,
      ),
    ),
    roadByName,
    heights,
    gridSize,
    size,
  );
};

/** Compiles ONLY explicitly authored `place` / `poi` declarations. */
export const compileExplicitPois = (
  source: WorldSourceUnit,
  heights: Float32Array,
  gridSize: number,
): readonly WorldCompiledPoi[] =>
  source.pois.map((p) => {
    const y = p.hasExplicitY
      ? p.at[1]
      : sampleVoxelColumnElevation(
          heights,
          gridSize,
          source.terrain.size,
          source.terrain.chunkSize,
          p.at[0],
          p.at[2],
        );
    return {
      name: p.name,
      asset: p.asset,
      position: [p.at[0], y, p.at[2]],
      facingDeg: p.facingDeg,
      scale: p.scale,
    };
  });

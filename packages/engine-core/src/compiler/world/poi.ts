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

const sampleSpanWaterFloor = (
  plan: ResolvedBridgePlan,
  heights: Float32Array,
  waterLevel: Float32Array | undefined,
  riverMask: Float32Array | undefined,
  gridSize: number,
  size: number,
): number => {
  if (!waterLevel) return -1e6;
  const cellSize = size / (gridSize - 1);
  let maxWater = -1e6;
  for (let k = 1; k <= 9; k += 1) {
    const along = (k / 10 - 0.5) * plan.span;
    const wx = plan.at[0] + plan.direction[0] * along;
    const wz = plan.at[1] + plan.direction[1] * along;
    const idx = worldGridIndex({ gridSize, size, cellSize }, wx, wz);
    const wet = waterLevel[idx]! > heights[idx]! + 0.05 || (riverMask?.[idx] ?? 0) >= 0.15;
    if (wet && waterLevel[idx]! > -1e5) maxWater = Math.max(maxWater, waterLevel[idx]!);
  }
  return maxWater > -1e5 ? maxWater + (plan.style === 'ford' ? FORD_BED_CLEARANCE : 1.5) : -1e6;
};

const resolveBridgeBankEnds = (
  plan: ResolvedBridgePlan,
  heights: Float32Array,
  gridSize: number,
  size: number,
  chunkSize: number,
  maxSlope: number,
  waterFloor: number,
  floodFloor?: Float32Array,
): readonly [number, number] => {
  const half = plan.span * 0.5;
  const [pa, pb] = [
    [plan.at[0] - plan.direction[0] * half, plan.at[1] - plan.direction[1] * half] as const,
    [plan.at[0] + plan.direction[0] * half, plan.at[1] + plan.direction[1] * half] as const,
  ];
  const endFloor =
    waterFloor > -1e5 ? Math.ceil(waterFloor - (plan.style === 'arch' ? 0.5 : 0)) : -1e6;
  const cellSize = size / (gridSize - 1);
  const bankMin = (x: number, z: number): number => {
    const ff = floodFloor?.[worldGridIndex({ gridSize, size, cellSize }, x, z)] ?? -1e6;
    return Math.max(endFloor, ff > -1e5 ? Math.round(ff) : -1e6);
  };
  const maxDrop = Math.max(1, Math.floor(plan.span * Math.min(0.24, maxSlope * 0.72)));
  return balanceBankEnds(
    sampleVoxelColumnElevation(heights, gridSize, size, chunkSize, pa[0], pa[1]),
    sampleVoxelColumnElevation(heights, gridSize, size, chunkSize, pb[0], pb[1]),
    maxDrop,
    bankMin(pa[0], pa[1]),
    bankMin(pb[0], pb[1]),
  );
};

const compileSingleBridge = (
  plan: ResolvedBridgePlan,
  heights: Float32Array,
  gridSize: number,
  size: number,
  chunkSize: number,
  maxSlope = 0.35,
  floodFloor?: Float32Array,
  waterLevel?: Float32Array,
  riverMask?: Float32Array,
): WorldCompiledBridge => {
  const waterFloor = sampleSpanWaterFloor(plan, heights, waterLevel, riverMask, gridSize, size);
  const [bankA, bankB] = resolveBridgeBankEnds(
    plan,
    heights,
    gridSize,
    size,
    chunkSize,
    maxSlope,
    waterFloor,
    floodFloor,
  );
  const bedH = sampleGridBilinear(heights, gridSize, size, plan.at[0], plan.at[1]);
  const clearance = plan.style === 'ford' ? FORD_BED_CLEARANCE : DECK_BED_CLEARANCE;
  const maxPeak = Math.min(bankA, bankB) + plan.span * 0.5 * Math.min(0.32, maxSlope * 0.85);
  const rawMid =
    plan.style === 'girder' || bedH >= Math.min(bankA, bankB) - 0.5
      ? Math.max((bankA + bankB) * 0.5, waterFloor)
      : Math.max((bankA + bankB) * 0.5, bedH + clearance, waterFloor);
  const deckMidY = Math.max(waterFloor, Math.min(maxPeak, rawMid + DECK_STYLE_RISE[plan.style]));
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
  waterLevel?: Float32Array,
  riverMask?: Float32Array,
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
      const idx = gz * gridSize + gx;
      if (
        (riverMask?.[idx] ?? 0) >= 0.15 ||
        (waterLevel ? waterLevel[idx]! > heights[idx]! + 0.05 : false)
      ) {
        continue;
      }
      if (Math.hypot(wx - bx, wz - bz) <= 2.2) heights[idx] = targetY;
    }
  }
};

const stampCoupledPairHeights = (
  prev: WorldCompiledBridge,
  cur: WorldCompiledBridge,
  pEnd: readonly [number, number],
  cStart: readonly [number, number],
  heights: Float32Array,
  gridSize: number,
  size: number,
  waterLevel?: Float32Array,
  riverMask?: Float32Array,
): void => {
  stampBridgeEndHeight(
    heights,
    gridSize,
    size,
    pEnd[0],
    pEnd[1],
    prev.deckEnds[1],
    waterLevel,
    riverMask,
  );
  stampBridgeEndHeight(
    heights,
    gridSize,
    size,
    cStart[0],
    cStart[1],
    cur.deckEnds[0],
    waterLevel,
    riverMask,
  );
  stampBridgeEndHeight(
    heights,
    gridSize,
    size,
    cur.position[0] + cur.direction[0] * cur.span * 0.5,
    cur.position[2] + cur.direction[1] * cur.span * 0.5,
    cur.deckEnds[1],
    waterLevel,
    riverMask,
  );
};

interface MutableBridge extends Omit<WorldCompiledBridge, 'deckEnds' | 'position'> {
  deckEnds: [number, number];
  position: WorldCompiledBridge['position'];
}

const couplePair = (
  prev: MutableBridge,
  cur: MutableBridge,
  maxS: number,
  heights: Float32Array,
  gridSize: number,
  size: number,
  waterLevel?: Float32Array,
  riverMask?: Float32Array,
): void => {
  const pEnd = [
    prev.position[0] + prev.direction[0] * prev.span * 0.5,
    prev.position[2] + prev.direction[1] * prev.span * 0.5,
  ] as const;
  const cStart = [
    cur.position[0] - cur.direction[0] * cur.span * 0.5,
    cur.position[2] - cur.direction[1] * cur.span * 0.5,
  ] as const;
  if (Math.hypot(cStart[0] - pEnd[0], cStart[1] - pEnd[1]) >= 16) return;
  const dropP = Math.max(1, Math.floor(prev.span * Math.min(0.24, maxS * 0.72)));
  const dropC = Math.max(1, Math.floor(cur.span * Math.min(0.24, maxS * 0.72)));
  const mid = Math.round((prev.deckEnds[1] + cur.deckEnds[0]) * 0.5);
  const lowEnd = Math.max(mid - dropC, cur.deckEnds[1] - 1);
  const joinY = Math.min(mid, lowEnd + dropC);
  [prev.deckEnds[1], cur.deckEnds[0], cur.deckEnds[1]] = [joinY, joinY, lowEnd];
  prev.deckEnds[0] = Math.max(joinY - dropP, Math.min(joinY + dropP, prev.deckEnds[0]));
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
  stampCoupledPairHeights(prev, cur, pEnd, cStart, heights, gridSize, size, waterLevel, riverMask);
};

const coupleAdjacentBridges = (
  compiled: WorldCompiledBridge[],
  roadByName: ReadonlyMap<string, WorldCompiledRoad>,
  heights: Float32Array,
  gridSize: number,
  size: number,
  waterLevel?: Float32Array,
  riverMask?: Float32Array,
): WorldCompiledBridge[] => {
  const out: MutableBridge[] = compiled.map((b) => ({
    ...b,
    deckEnds: [b.deckEnds[0], b.deckEnds[1]] as [number, number],
  }));
  for (let i = 1; i < out.length; i += 1) {
    const [prev, cur] = [out[i - 1]!, out[i]!];
    if (prev.roadName !== cur.roadName) continue;
    const maxS = roadByName.get(cur.roadName)?.maxSlopeLimit ?? 0.35;
    couplePair(prev, cur, maxS, heights, gridSize, size, waterLevel, riverMask);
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
  waterLevel?: Float32Array,
  riverMask?: Float32Array,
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
        waterLevel,
        riverMask,
      ),
    ),
    roadByName,
    heights,
    gridSize,
    size,
    waterLevel,
    riverMask,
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

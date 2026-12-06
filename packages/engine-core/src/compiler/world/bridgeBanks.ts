import type { WorldBridgeStyle } from '../../project/world/contract';
import { gridWorldCoord, sampleGridBilinear } from './noise';
import { isWaterCell, worldGridIndex } from './walkability';

interface BankPlanSpec {
  readonly at: readonly [number, number];
  readonly direction: readonly [number, number];
  readonly span: number;
  readonly width: number;
  readonly style: WorldBridgeStyle;
}

interface BankTerrainEnv {
  readonly heights: Float32Array;
  readonly waterLevel: Float32Array;
  readonly riverMask: Float32Array;
  readonly floodFloor?: Float32Array;
  readonly lockedPads: Uint8Array;
  readonly seaLevel: number;
  readonly gridSize: number;
  readonly size: number;
  readonly cellSize: number;
}

interface ResolvedBankPair {
  readonly b: BankPlanSpec;
  readonly endA: readonly [number, number];
  readonly endB: readonly [number, number];
  yA: number;
  yB: number;
  readonly lockedA: boolean;
  readonly lockedB: boolean;
  readonly maxStep: number;
}

const stampAbutmentCell = (
  b: BankPlanSpec,
  bx: number,
  bz: number,
  wx: number,
  wz: number,
  idx: number,
  targetY: number,
  halfW: number,
  minBankAlong: number,
  water: BankTerrainEnv,
): void => {
  const along = Math.abs((wx - b.at[0]) * b.direction[0] + (wz - b.at[1]) * b.direction[1]);
  if (along < minBankAlong || Math.hypot(wx - bx, wz - bz) > halfW || water.lockedPads[idx]) return;
  const rm = water.riverMask[idx]!;
  if (rm > 0.25 || (rm >= 0.12 && water.waterLevel[idx]! > water.heights[idx]! + 0.05)) return;
  water.heights[idx] = targetY;
  if (rm < 0.12) {
    water.waterLevel[idx] = -1e6;
    water.riverMask[idx] = 0;
  }
  water.lockedPads[idx] = 1;
};

const stampAbutmentBankLock = (
  b: BankPlanSpec,
  bx: number,
  bz: number,
  targetY: number,
  halfW: number,
  water: BankTerrainEnv,
): void => {
  const half = water.size * 0.5;
  const radCells = Math.ceil((halfW + water.cellSize) / water.cellSize);
  const cx = Math.max(0, Math.min(water.gridSize - 1, Math.round((bx + half) / water.cellSize)));
  const cz = Math.max(0, Math.min(water.gridSize - 1, Math.round((bz + half) / water.cellSize)));
  const minBankAlong = b.span * 0.44;
  for (
    let gz = Math.max(0, cz - radCells);
    gz <= Math.min(water.gridSize - 1, cz + radCells);
    gz += 1
  ) {
    const wz = gridWorldCoord(gz, water.gridSize, water.size);
    for (
      let gx = Math.max(0, cx - radCells);
      gx <= Math.min(water.gridSize - 1, cx + radCells);
      gx += 1
    ) {
      const wx = gridWorldCoord(gx, water.gridSize, water.size);
      stampAbutmentCell(
        b,
        bx,
        bz,
        wx,
        wz,
        gz * water.gridSize + gx,
        targetY,
        halfW,
        minBankAlong,
        water,
      );
    }
  }
};

const sampleBankMinY = (
  b: BankPlanSpec,
  water: BankTerrainEnv,
  endA: readonly [number, number],
  endB: readonly [number, number],
  idxA: number,
  idxB: number,
  midIdx: number,
) => {
  const isMidWet =
    water.riverMask[midIdx]! > 0.08 ||
    isWaterCell(water.heights, water.waterLevel, water.seaLevel, midIdx);
  const floorA = water.floodFloor?.[idxA] ?? water.seaLevel + 0.88;
  const floorB = water.floodFloor?.[idxB] ?? water.seaLevel + 0.88;
  const bedH = sampleGridBilinear(water.heights, water.gridSize, water.size, b.at[0], b.at[1]);
  const minBank = isMidWet
    ? bedH + (b.style === 'ford' ? 0.35 : 1.5) - Math.min(1.5, b.span * 0.08)
    : -1e6;
  const samp = (pt: readonly [number, number], fl: number) =>
    Math.round(
      Math.max(
        fl,
        minBank,
        sampleGridBilinear(water.heights, water.gridSize, water.size, pt[0], pt[1]),
      ),
    );
  return { floorA, floorB, minBank, yA: samp(endA, floorA), yB: samp(endB, floorB) };
};

const resolveBankPair = (b: BankPlanSpec, water: BankTerrainEnv): ResolvedBankPair => {
  const half = b.span * 0.5;
  const endA = [b.at[0] - b.direction[0] * half, b.at[1] - b.direction[1] * half] as const;
  const endB = [b.at[0] + b.direction[0] * half, b.at[1] + b.direction[1] * half] as const;
  const [idxA, idxB, midIdx] = [
    worldGridIndex(water, endA[0], endA[1]),
    worldGridIndex(water, endB[0], endB[1]),
    worldGridIndex(water, b.at[0], b.at[1]),
  ];
  const {
    floorA,
    floorB,
    minBank,
    yA: rawA,
    yB: rawB,
  } = sampleBankMinY(b, water, endA, endB, idxA, idxB, midIdx);
  const maxStep = Math.max(2, Math.floor(b.span * 0.18));
  const [lockedA, lockedB] = [water.lockedPads[idxA] === 1, water.lockedPads[idxB] === 1];
  let [yA, yB] = [rawA, rawB];
  if (lockedA && !lockedB) yB = Math.max(yA - maxStep, Math.min(yA + maxStep, yB));
  else if (lockedB && !lockedA) yA = Math.max(yB - maxStep, Math.min(yB + maxStep, yA));
  else if (Math.abs(yA - yB) > maxStep) {
    const mid = Math.max(floorA, floorB, minBank, (yA + yB) * 0.5);
    yA = Math.round(Math.max(mid - maxStep * 0.5, Math.min(mid + maxStep * 0.5, yA)));
    yB = Math.round(Math.max(mid - maxStep * 0.5, Math.min(mid + maxStep * 0.5, yB)));
  }
  return { b, endA, endB, yA, yB, lockedA, lockedB, maxStep };
};

const couplePairGap = (prev: ResolvedBankPair, cur: ResolvedBankPair): void => {
  const gap = Math.hypot(cur.endA[0] - prev.endB[0], cur.endA[1] - prev.endB[1]);
  if (gap >= 18) return;
  const cap = Math.max(1, Math.floor(gap * 0.28));
  if (Math.abs(prev.yB - cur.yA) <= cap) return;
  const target = Math.round((prev.yB + cur.yA) * 0.5);
  if (!prev.lockedB) {
    prev.yB = Math.max(
      target - Math.floor(cap * 0.5),
      Math.min(target + Math.floor(cap * 0.5), prev.yB),
    );
    if (!prev.lockedA)
      prev.yA = Math.max(prev.yB - prev.maxStep, Math.min(prev.yB + prev.maxStep, prev.yA));
  }
  if (!cur.lockedA) {
    cur.yA = Math.max(prev.yB - cap, Math.min(prev.yB + cap, cur.yA));
    if (!cur.lockedB)
      cur.yB = Math.max(cur.yA - cur.maxStep, Math.min(cur.yA + cur.maxStep, cur.yB));
  }
};

/** Resolves coupled abutment elevations for all bridges on a road and locks dry bank pads. */
export const gradeBridgeBankPairs = (
  bridges: readonly BankPlanSpec[],
  water: BankTerrainEnv,
): void => {
  const pairs = bridges.map((b) => resolveBankPair(b, water));
  for (let pass = 0; pass < 4; pass += 1) {
    for (let i = 1; i < pairs.length; i += 1) couplePairGap(pairs[i - 1]!, pairs[i]!);
  }
  for (const p of pairs) {
    const lockR = Math.min(2.8, Math.max(2.0, p.b.width * 0.4));
    stampAbutmentBankLock(p.b, p.endA[0], p.endA[1], p.yA, lockR, water);
    stampAbutmentBankLock(p.b, p.endB[0], p.endB[1], p.yB, lockR, water);
  }
};

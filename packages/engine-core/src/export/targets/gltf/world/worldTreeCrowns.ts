/**
 * Chunk-aligned Z^3 cutout leaf-block volume and species canopy stamping helpers.
 * Enforces strict solid-block priority so trunks & branches remain visible through 16x16 leaf pores.
 */
import { worldBlockHash } from './worldBlockHash';
import { getLayerLocal, type ChunkVoxelVolume } from './worldChunkVolume';
import { LEAF_SPECIES_IDS, type LeafBlockSpecies } from './worldLeafTex';
import type { BlockPropEntry } from './worldTreeIndex';

export interface ChunkLeafVolume {
  readonly originX: number;
  readonly originZ: number;
  readonly n: number;
  readonly stride: number;
  readonly stepM: number;
  readonly stepY: number;
  readonly minY: number;
  readonly height: number;
  /** `0` = empty, `1..6` = `LEAF_SPECIES_IDS[v - 1]`. */
  readonly cells: Uint8Array;
  /** Tree ground Y per leaf voxel (for height-attenuated canopy sway). */
  readonly baseY: Int16Array;
  count: number;
}

export interface OakPlan {
  readonly isBig: boolean;
  readonly isAncient: boolean;
  readonly trunkH: number;
  readonly branchTips: readonly (readonly [number, number, number])[];
}

const LEAF_CODE: Readonly<Record<LeafBlockSpecies, number>> = Object.fromEntries(
  LEAF_SPECIES_IDS.map((sp, i) => [sp, i + 1]),
) as Readonly<Record<LeafBlockSpecies, number>>;

const CARDINALS: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

const DIAGONALS: readonly (readonly [number, number])[] = [
  [1, 1],
  [-1, 1],
  [1, -1],
  [-1, -1],
];

export const createEmptyLeafVolume = (vol: ChunkVoxelVolume): ChunkLeafVolume => {
  const total = vol.stride * vol.stride * vol.height;
  return {
    originX: vol.originX,
    originZ: vol.originZ,
    n: vol.n,
    stride: vol.stride,
    stepM: vol.stepM,
    stepY: vol.stepY,
    minY: vol.minY,
    height: vol.height,
    cells: new Uint8Array(total),
    baseY: new Int16Array(total),
    count: 0,
  };
};

export const leafVoxelIndex = (lv: ChunkLeafVolume, px: number, ly: number, pz: number): number =>
  (pz * lv.stride + px) * lv.height + ly;

export const getLeafLocal = (lv: ChunkLeafVolume, cx: number, ly: number, cz: number): number => {
  const [px, pz] = [cx + 1, cz + 1];
  if (px < 0 || px >= lv.stride || pz < 0 || pz >= lv.stride || ly < 0 || ly >= lv.height) {
    return 0;
  }
  return lv.cells[leafVoxelIndex(lv, px, ly, pz)]!;
};

const setLeafWorld = (
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  wx: number,
  wy: number,
  wz: number,
  species: LeafBlockSpecies,
  groundY: number,
): void => {
  const cx = Math.floor((wx - lv.originX) / lv.stepM);
  const cz = Math.floor((wz - lv.originZ) / lv.stepM);
  const ly = Math.floor((wy - lv.minY) / lv.stepY);
  const [px, pz] = [cx + 1, cz + 1];
  if (px < 0 || px >= lv.stride || pz < 0 || pz >= lv.stride || ly < 0 || ly >= lv.height) return;
  if (getLayerLocal(vol, cx, ly, cz) >= 0) return;
  const idx = leafVoxelIndex(lv, px, ly, pz);
  if (lv.cells[idx] === 0) lv.count += 1;
  lv.cells[idx] = LEAF_CODE[species];
  lv.baseY[idx] = groundY;
};

const rotXz = (dx: number, dz: number, steps: 0 | 1 | 2 | 3): readonly [number, number] => {
  if (steps === 1) return [dz, -dx];
  if (steps === 2) return [-dx, -dz];
  if (steps === 3) return [-dz, dx];
  return [dx, dz];
};

const shouldDropCorner = (
  cx: number,
  wy: number,
  cz: number,
  dx: number,
  dz: number,
  rad: number,
  seed: number,
  dropCorners: boolean,
): boolean =>
  dropCorners &&
  Math.abs(dx) === rad &&
  Math.abs(dz) === rad &&
  (worldBlockHash(cx + dx, wy, cz + dz, seed) & 1) === 0;

const stampLeafDisc = (
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  cx: number,
  wy: number,
  cz: number,
  rad: number,
  species: LeafBlockSpecies,
  groundY: number,
  seed: number,
  dropCorners: boolean,
  maxManhattan = rad * 2,
): void => {
  for (let dz = -rad; dz <= rad; dz += 1) {
    for (let dx = -rad; dx <= rad; dx += 1) {
      if (Math.abs(dx) + Math.abs(dz) > maxManhattan) continue;
      if (shouldDropCorner(cx, wy, cz, dx, dz, rad, seed, dropCorners)) continue;
      setLeafWorld(vol, lv, cx + dx, wy, cz + dz, species, groundY);
    }
  }
};

/** A round, low crown with ripe fruit showing through it. */
const stampFruitLeaves = (
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  e: BlockPropEntry,
  trunkH: number,
  seed: number,
): void => {
  const y = e.groundY + trunkH;
  stampLeafDisc(vol, lv, e.bx, y - 1, e.bz, 1, 'oak', e.groundY, seed, false);
  stampLeafDisc(vol, lv, e.bx, y, e.bz, 1, 'oak', e.groundY, seed, false, 1);
  const ripe = worldBlockHash(e.bx, e.groundY, e.bz, seed + 211);
  CARDINALS.forEach(([dx, dz], i) => {
    if (((ripe >>> i) & 1) === 0) return;
    setLeafWorld(vol, lv, e.bx + dx, y - 1 + (i & 1), e.bz + dz, 'berry', e.groundY);
  });
};

/** The broad lower storey only an old tree on a green grows into. */
const stampGrandTier = (
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  e: BlockPropEntry,
  trunkH: number,
  seed: number,
): void => {
  const y = e.groundY + trunkH;
  stampLeafDisc(vol, lv, e.bx, y - 2, e.bz, 4, 'oak', e.groundY, seed + 223, true, 5);
  stampLeafDisc(vol, lv, e.bx, y - 1, e.bz, 4, 'oak', e.groundY, seed + 227, true, 5);
  stampLeafDisc(vol, lv, e.bx, y, e.bz, 3, 'oak', e.groundY, seed + 229, true, 4);
  stampLeafDisc(vol, lv, e.bx, y + 1, e.bz, 2, 'oak', e.groundY, seed + 233, false, 3);
  stampLeafDisc(vol, lv, e.bx, y + 2, e.bz, 1, 'oak', e.groundY, seed + 239, false, 1);
};

export const stampOakLeaves = (
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  e: BlockPropEntry,
  plan: OakPlan,
  seed: number,
): void => {
  if (e.habit === 'fruit') return stampFruitLeaves(vol, lv, e, plan.trunkH, seed);
  if (e.habit === 'grand') stampGrandTier(vol, lv, e, plan.trunkH, seed);
  const topY = e.groundY + plan.trunkH;
  stampLeafDisc(vol, lv, e.bx, topY - 2, e.bz, 2, 'oak', e.groundY, seed, true);
  stampLeafDisc(vol, lv, e.bx, topY - 1, e.bz, 2, 'oak', e.groundY, seed + 17, true);
  stampLeafDisc(vol, lv, e.bx, topY, e.bz, 1, 'oak', e.groundY, seed + 31, false);
  stampLeafDisc(vol, lv, e.bx, topY + 1, e.bz, 1, 'oak', e.groundY, seed + 53, false, 1);
  if (!plan.isBig) return;
  for (const [tx, ty, tz] of plan.branchTips) {
    stampLeafDisc(vol, lv, tx, ty, tz, 1, 'oak', e.groundY, seed + 71, false);
    stampLeafDisc(vol, lv, tx, ty + 1, tz, 1, 'oak', e.groundY, seed + 101, false, 1);
  }
};

export const stampBirchLeaves = (
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  e: BlockPropEntry,
  trunkH: number,
  seed: number,
): void => {
  const topY = e.groundY + trunkH;
  stampLeafDisc(vol, lv, e.bx, topY - 2, e.bz, 2, 'birch', e.groundY, seed, true);
  stampLeafDisc(vol, lv, e.bx, topY - 1, e.bz, 2, 'birch', e.groundY, seed + 13, true);
  stampLeafDisc(vol, lv, e.bx, topY, e.bz, 1, 'birch', e.groundY, seed + 29, false);
  stampLeafDisc(vol, lv, e.bx, topY + 1, e.bz, 1, 'birch', e.groundY, seed + 47, false, 1);
};

const coniferWhorlRadii = (
  dy: number,
  span: number,
  wy: number,
  topY: number,
): readonly [number, number] => {
  if (dy === 0) return [3, 4];
  if (dy === 1) return [2, 3];
  if (wy >= topY) return [1, 1];
  const t = dy / span;
  if (t > 0.72) return [1, 2];
  return (dy & 1) === 0 ? [2, 3] : [1, 2];
};

export const stampConiferLeaves = (
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  e: BlockPropEntry,
  trunkH: number,
  seed: number,
): void => {
  const topY = e.groundY + trunkH;
  const startY = e.groundY + 3;
  const span = Math.max(1, topY + 1 - startY);
  for (let wy = startY; wy <= topY + 1; wy += 1) {
    const [rad, maxMan] = coniferWhorlRadii(wy - startY, span, wy, topY);
    stampLeafDisc(vol, lv, e.bx, wy, e.bz, rad, 'conifer', e.groundY, seed + wy, false, maxMan);
  }
  setLeafWorld(vol, lv, e.bx, topY + 2, e.bz, 'conifer', e.groundY);
};

export const stampPalmLeaves = (
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  e: BlockPropEntry,
  crown: readonly [number, number, number],
  seed: number,
): void => {
  const [cx, cy, cz] = crown;
  stampLeafDisc(vol, lv, cx, cy, cz, 1, 'palm', e.groundY, seed, false, 1);
  for (const [dx, dz] of CARDINALS) {
    setLeafWorld(vol, lv, cx + dx, cy + 1, cz + dz, 'palm', e.groundY);
    setLeafWorld(vol, lv, cx + dx * 2, cy + 1, cz + dz * 2, 'palm', e.groundY);
    setLeafWorld(vol, lv, cx + dx * 3, cy, cz + dz * 3, 'palm', e.groundY);
    setLeafWorld(vol, lv, cx + dx * 4, cy - 1, cz + dz * 4, 'palm', e.groundY);
  }
  for (const [dx, dz] of DIAGONALS) {
    setLeafWorld(vol, lv, cx + dx, cy, cz + dz, 'palm', e.groundY);
    setLeafWorld(vol, lv, cx + dx * 2, cy - 1, cz + dz * 2, 'palm', e.groundY);
  }
};

export const stampShrubOrHedgeLeaves = (
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  e: BlockPropEntry,
  seed: number,
): void => {
  const sp: LeafBlockSpecies = e.berries ? 'berry' : 'shrub';
  if (e.variant === 'hedge') {
    const [dx, dz] = rotXz(1, 0, e.rotSteps);
    for (let i = -1; i <= 1; i += 1) {
      setLeafWorld(vol, lv, e.bx + dx * i, e.groundY, e.bz + dz * i, 'shrub', e.groundY);
      setLeafWorld(vol, lv, e.bx + dx * i, e.groundY + 1, e.bz + dz * i, 'shrub', e.groundY);
    }
    return;
  }
  stampLeafDisc(vol, lv, e.bx, e.groundY, e.bz, 1, sp, e.groundY, seed, false, 1);
  setLeafWorld(vol, lv, e.bx, e.groundY + 1, e.bz, sp, e.groundY);
};

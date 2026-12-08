/**
 * Z^3 terrain-fused voxel block trees, branches, root buttresses, boulders, and fallen logs.
 * Stamps 1m^3 bark/stone blocks directly into `ChunkVoxelVolume` and delegates leaf crowns
 * to `worldTreeCrowns.ts` with strict solid-block priority and zero chunk seams.
 */
import type { WorldProduct } from '../../../../compiler/world/contract';
import { atlasTileIndex, resolveAnyTileLayer } from './worldAtlas';
import { worldBlockHash } from './worldBlockHash';
import {
  getLayerWorld,
  setVoxelLocal,
  setVoxelWorld,
  type ChunkVoxelVolume,
} from './worldChunkVolume';
import type { ChunkColumnScratch } from './worldColumns';
import {
  createEmptyLeafVolume,
  stampBirchLeaves,
  stampConiferLeaves,
  stampOakLeaves,
  stampPalmLeaves,
  stampShrubOrHedgeLeaves,
  type ChunkLeafVolume,
  type OakPlan,
} from './worldTreeCrowns';
import { getChunkBlockProps, type BlockPropEntry } from './worldTreeIndex';

export type { ChunkLeafVolume };

const DIRT_LAYER = atlasTileIndex('dirt');
const MOSS_LAYER = atlasTileIndex('moss');
const ROCK_LAYER = atlasTileIndex('alpine_rock');
const TERRACOTTA_LAYER = atlasTileIndex('terracotta');
const OAK_LOG_LAYER = resolveAnyTileLayer('arch_oak_log');
const BIRCH_LOG_LAYER = resolveAnyTileLayer('arch_birch_log');
const SPRUCE_LOG_LAYER = resolveAnyTileLayer('arch_timber_frame');
const PALM_LOG_LAYER = resolveAnyTileLayer('arch_palm_log');
const MOSS_STONE_LAYER = resolveAnyTileLayer('arch_moss_brick');

const ORGANIC_GROUND_LAYERS: ReadonlySet<number> = new Set([
  atlasTileIndex('grass_top'),
  MOSS_LAYER,
  atlasTileIndex('snow_top'),
  atlasTileIndex('tundra_lichen'),
  resolveAnyTileLayer('grass_top_tropical'),
]);

const CARDINALS: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

const rotXz = (dx: number, dz: number, steps: 0 | 1 | 2 | 3): readonly [number, number] => {
  if (steps === 1) return [dz, -dx];
  if (steps === 2) return [-dx, -dz];
  if (steps === 3) return [-dz, dx];
  return [dx, dz];
};

const markGroundOccupied = (
  vol: ChunkVoxelVolume,
  scratch: ChunkColumnScratch | undefined,
  wx: number,
  wz: number,
): void => {
  if (!scratch || vol.stepM !== 1) return;
  const cx = wx - vol.originX;
  const cz = wz - vol.originZ;
  if (cx < 0 || cx >= vol.n || cz < 0 || cz >= vol.n) return;
  scratch.flags[cz * vol.n + cx] = (scratch.flags[cz * vol.n + cx]! | 8) & 0xff;
};

const convertSoilAndAnchor = (
  vol: ChunkVoxelVolume,
  wx: number,
  groundY: number,
  wz: number,
  barkLayer: number,
  scratch?: ChunkColumnScratch,
): void => {
  markGroundOccupied(vol, scratch, wx, wz);
  const below = getLayerWorld(vol, wx, groundY - 1, wz);
  if (below >= 0) {
    if (ORGANIC_GROUND_LAYERS.has(below)) setVoxelWorld(vol, wx, groundY - 1, wz, DIRT_LAYER);
    return;
  }
  for (let d = 1; d <= 4; d += 1) {
    const wy = groundY - d;
    if (getLayerWorld(vol, wx, wy, wz) >= 0) break;
    setVoxelWorld(vol, wx, wy, wz, barkLayer);
  }
};

const stampRootButtresses = (
  vol: ChunkVoxelVolume,
  bx: number,
  groundY: number,
  bz: number,
  barkLayer: number,
  hash: number,
  mature: boolean,
  scratch?: ChunkColumnScratch,
): void => {
  for (let i = 0; i < 4; i += 1) {
    const [dx, dz] = CARDINALS[i]!;
    const [rx, rz] = [bx + dx, bz + dz];
    const slopeAir = getLayerWorld(vol, rx, groundY - 1, rz) < 0;
    const placeButtress = slopeAir || (mature && ((hash >>> (10 + i)) & 1) === 1);
    if (!placeButtress) continue;
    if (mature) setVoxelWorld(vol, rx, groundY, rz, barkLayer);
    if (slopeAir) {
      setVoxelWorld(vol, rx, groundY - 1, rz, barkLayer);
      if (getLayerWorld(vol, rx, groundY - 2, rz) < 0) {
        setVoxelWorld(vol, rx, groundY - 2, rz, barkLayer);
      }
    }
    convertSoilAndAnchor(vol, rx, groundY, rz, barkLayer, scratch);
  }
};

const stampSteppedBranch = (
  vol: ChunkVoxelVolume,
  sx: number,
  sy: number,
  sz: number,
  dx: number,
  dz: number,
  len: number,
  rise: number,
  barkLayer: number,
): readonly [number, number, number] => {
  let [x, y, z] = [sx, sy, sz];
  for (let step = 1; step <= len; step += 1) {
    x += dx;
    z += dz;
    setVoxelWorld(vol, x, y, z, barkLayer);
    if (rise > 0 && step >= Math.max(1, len - rise + 1)) {
      y += 1;
      setVoxelWorld(vol, x, y, z, barkLayer);
    }
  }
  return [x, y, z];
};

/** A low pruned trunk with no limbs of its own; the crown does the work. */
const stampFruitSolid = (
  vol: ChunkVoxelVolume,
  e: BlockPropEntry,
  hash: number,
  scratch?: ChunkColumnScratch,
): OakPlan => {
  const trunkH = 3 + ((hash >>> 5) & 1);
  convertSoilAndAnchor(vol, e.bx, e.groundY, e.bz, OAK_LOG_LAYER, scratch);
  for (let y = 0; y < trunkH; y += 1) {
    setVoxelWorld(vol, e.bx, e.groundY + y, e.bz, OAK_LOG_LAYER);
  }
  return { isBig: false, isAncient: false, trunkH, branchTips: [] };
};

/** Size class of a broadleaf: chance decides in the wild, the village decides on its green. */
const oakGrowth = (habit: BlockPropEntry['habit'], hash: number) => {
  if (habit === 'grand') return { isBig: true, isAncient: true, trunkH: 9, limbs: 4 };
  return (hash & 7) < 3
    ? {
        isBig: true,
        isAncient: ((hash >>> 3) & 3) === 0,
        trunkH: 7 + ((hash >>> 5) % 3),
        limbs: 3 + ((hash >>> 7) % 3),
      }
    : {
        isBig: false,
        isAncient: false,
        trunkH: 5 + ((hash >>> 5) & 1),
        limbs: 1 + ((hash >>> 7) & 1),
      };
};

const stampOakSolid = (
  vol: ChunkVoxelVolume,
  e: BlockPropEntry,
  hash: number,
  scratch?: ChunkColumnScratch,
): OakPlan => {
  const { isBig, isAncient, trunkH, limbs } = oakGrowth(e.habit, hash);
  const cols: readonly (readonly [number, number])[] = isAncient
    ? [
        [0, 0],
        [1, 0],
        [0, 1],
        [1, 1],
      ]
    : [[0, 0]];
  for (const [lx, lz] of cols) {
    const [rx, rz] = rotXz(lx, lz, e.rotSteps);
    convertSoilAndAnchor(vol, e.bx + rx, e.groundY, e.bz + rz, OAK_LOG_LAYER, scratch);
    for (let y = 0; y < trunkH; y += 1) {
      setVoxelWorld(vol, e.bx + rx, e.groundY + y, e.bz + rz, OAK_LOG_LAYER);
    }
  }
  stampRootButtresses(vol, e.bx, e.groundY, e.bz, OAK_LOG_LAYER, hash, isBig, scratch);
  const tips: [number, number, number][] = [];
  for (let i = 0; i < limbs; i += 1) {
    const [dx0, dz0] = CARDINALS[(i + e.rotSteps) & 3]!;
    const by = e.groundY + trunkH - 3 + (i % 2);
    const len = isBig ? 2 + ((hash >>> (14 + i)) & 1) : 1;
    const rise = isBig ? 1 + ((hash >>> (18 + i)) & 1) : 0;
    tips.push([...stampSteppedBranch(vol, e.bx, by, e.bz, dx0, dz0, len, rise, OAK_LOG_LAYER)]);
  }
  return { isBig, isAncient, trunkH, branchTips: tips };
};

const stampBirchSolid = (
  vol: ChunkVoxelVolume,
  e: BlockPropEntry,
  hash: number,
  scratch?: ChunkColumnScratch,
): number => {
  const trunkH = 6 + ((hash >>> 4) & 3);
  convertSoilAndAnchor(vol, e.bx, e.groundY, e.bz, BIRCH_LOG_LAYER, scratch);
  for (let y = 0; y < trunkH; y += 1) {
    setVoxelWorld(vol, e.bx, e.groundY + y, e.bz, BIRCH_LOG_LAYER);
  }
  stampRootButtresses(vol, e.bx, e.groundY, e.bz, BIRCH_LOG_LAYER, hash, false, scratch);
  if (trunkH >= 7) {
    const [dx, dz] = CARDINALS[e.rotSteps]!;
    setVoxelWorld(vol, e.bx + dx, e.groundY + trunkH - 2, e.bz + dz, BIRCH_LOG_LAYER);
  }
  return trunkH;
};

const stampConiferSolid = (
  vol: ChunkVoxelVolume,
  e: BlockPropEntry,
  hash: number,
  scratch?: ChunkColumnScratch,
): number => {
  const trunkH = 8 + ((hash >>> 4) % 5);
  convertSoilAndAnchor(vol, e.bx, e.groundY, e.bz, SPRUCE_LOG_LAYER, scratch);
  for (let y = 0; y < trunkH; y += 1) {
    setVoxelWorld(vol, e.bx, e.groundY + y, e.bz, SPRUCE_LOG_LAYER);
  }
  stampRootButtresses(vol, e.bx, e.groundY, e.bz, SPRUCE_LOG_LAYER, hash, true, scratch);
  for (const [dx, dz] of CARDINALS) {
    setVoxelWorld(vol, e.bx + dx, e.groundY + 3, e.bz + dz, SPRUCE_LOG_LAYER);
    if (trunkH >= 10) setVoxelWorld(vol, e.bx + dx, e.groundY + 6, e.bz + dz, SPRUCE_LOG_LAYER);
  }
  return trunkH;
};

const stampPalmSolid = (
  vol: ChunkVoxelVolume,
  e: BlockPropEntry,
  hash: number,
  scratch?: ChunkColumnScratch,
): readonly [number, number, number] => {
  const trunkH = 7 + ((hash >>> 4) % 3);
  const [ldx, ldz] = rotXz(1, 0, e.rotSteps);
  convertSoilAndAnchor(vol, e.bx, e.groundY, e.bz, PALM_LOG_LAYER, scratch);
  let [x, z] = [e.bx, e.bz];
  for (let y = 0; y < trunkH; y += 1) {
    if (y > 0 && y % 3 === 0) {
      setVoxelWorld(vol, x, e.groundY + y, z, PALM_LOG_LAYER);
      x += ldx;
      z += ldz;
    }
    setVoxelWorld(vol, x, e.groundY + y, z, PALM_LOG_LAYER);
  }
  return [x, e.groundY + trunkH, z];
};

const stampDeadSolid = (
  vol: ChunkVoxelVolume,
  e: BlockPropEntry,
  hash: number,
  scratch?: ChunkColumnScratch,
): void => {
  const trunkH = 5 + ((hash >>> 4) % 3);
  convertSoilAndAnchor(vol, e.bx, e.groundY, e.bz, SPRUCE_LOG_LAYER, scratch);
  for (let y = 0; y < trunkH; y += 1) {
    setVoxelWorld(vol, e.bx, e.groundY + y, e.bz, SPRUCE_LOG_LAYER);
  }
  stampRootButtresses(vol, e.bx, e.groundY, e.bz, SPRUCE_LOG_LAYER, hash, true, scratch);
  for (let i = 0; i < 3; i += 1) {
    const [dx, dz] = CARDINALS[(i + e.rotSteps) & 3]!;
    stampSteppedBranch(
      vol,
      e.bx,
      e.groundY + 2 + i,
      e.bz,
      dx,
      dz,
      1 + (i & 1),
      1,
      SPRUCE_LOG_LAYER,
    );
  }
};

const stampFallenLogSolid = (
  vol: ChunkVoxelVolume,
  e: BlockPropEntry,
  hash: number,
  scratch?: ChunkColumnScratch,
): void => {
  const len = 3 + ((hash >>> 4) % 3);
  const [dx, dz] = rotXz(1, 0, e.rotSteps);
  for (let i = 0; i < len; i += 1) {
    const [wx, wz] = [e.bx + dx * (i - 1), e.bz + dz * (i - 1)];
    setVoxelWorld(vol, wx, e.groundY, wz, OAK_LOG_LAYER);
    convertSoilAndAnchor(vol, wx, e.groundY, wz, OAK_LOG_LAYER, scratch);
    if (i === 1 && ((hash >>> 8) & 1) === 1) setVoxelWorld(vol, wx, e.groundY + 1, wz, MOSS_LAYER);
  }
};

const stampBoulderCell = (
  vol: ChunkVoxelVolume,
  e: BlockPropEntry,
  dx: number,
  dz: number,
  stone: number,
  accent: number,
  hash: number,
  scratch?: ChunkColumnScratch,
): void => {
  const [rx, rz] = rotXz(dx, dz, e.rotSteps);
  const [wx, wz] = [e.bx + rx, e.bz + rz];
  const cellLayer = ((hash ^ (dx * 31 + dz * 17)) & 3) === 0 ? accent : stone;
  setVoxelWorld(vol, wx, e.groundY, wz, cellLayer);
  convertSoilAndAnchor(vol, wx, e.groundY, wz, stone, scratch);
  if (dx === 0 && dz === 0) setVoxelWorld(vol, wx, e.groundY + 1, wz, accent);
};

const stampBoulderSolid = (
  vol: ChunkVoxelVolume,
  e: BlockPropEntry,
  hash: number,
  scratch?: ChunkColumnScratch,
): void => {
  const stone = e.isDesertRock ? TERRACOTTA_LAYER : ROCK_LAYER;
  const accent = e.isDesertRock ? TERRACOTTA_LAYER : MOSS_STONE_LAYER;
  const large = ((hash >>> 4) & 1) === 1;
  const [z1, maxMan] = large ? [1, 2] : [0, 1];
  for (let dz = -1; dz <= z1; dz += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      if (Math.abs(dx) + Math.abs(dz) <= maxMan) {
        stampBoulderCell(vol, e, dx, dz, stone, accent, hash, scratch);
      }
    }
  }
};

interface StampedEntryState {
  readonly entry: BlockPropEntry;
  readonly oak?: OakPlan;
  readonly birchH?: number;
  readonly coniferH?: number;
  readonly palmCrown?: readonly [number, number, number];
}

const stampEntrySolid = (
  vol: ChunkVoxelVolume,
  entry: BlockPropEntry,
  seed: number,
  scratch?: ChunkColumnScratch,
): StampedEntryState => {
  const hash = worldBlockHash(entry.bx, entry.groundY, entry.bz, seed + 131);
  switch (entry.variant) {
    case 'oak': {
      const stamp = entry.habit === 'fruit' ? stampFruitSolid : stampOakSolid;
      return { entry, oak: stamp(vol, entry, hash, scratch) };
    }
    case 'birch':
      return { entry, birchH: stampBirchSolid(vol, entry, hash, scratch) };
    case 'conifer':
      return { entry, coniferH: stampConiferSolid(vol, entry, hash, scratch) };
    case 'palm':
      return { entry, palmCrown: stampPalmSolid(vol, entry, hash, scratch) };
    case 'dead':
      stampDeadSolid(vol, entry, hash, scratch);
      return { entry };
    case 'log':
      stampFallenLogSolid(vol, entry, hash, scratch);
      return { entry };
    case 'rock':
      stampBoulderSolid(vol, entry, hash, scratch);
      return { entry };
    case 'shrub':
    case 'hedge':
      markGroundOccupied(vol, scratch, entry.bx, entry.bz);
      return { entry };
    default:
      return { entry };
  }
};

const stampEntryLeaves = (
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  st: StampedEntryState,
  seed: number,
): void => {
  if (st.oak) stampOakLeaves(vol, lv, st.entry, st.oak, seed);
  else if (st.birchH !== undefined) stampBirchLeaves(vol, lv, st.entry, st.birchH, seed);
  else if (st.coniferH !== undefined) stampConiferLeaves(vol, lv, st.entry, st.coniferH, seed);
  else if (st.palmCrown) stampPalmLeaves(vol, lv, st.entry, st.palmCrown, seed);
  else if (st.entry.variant === 'shrub' || st.entry.variant === 'hedge') {
    stampShrubOrHedgeLeaves(vol, lv, st.entry, seed);
  }
};

/**
 * Stamps all block-based trees, branches, root buttresses, boulders, and fallen logs overlapping
 * `vol` into `vol` (solid pass first) and returns the chunk-aligned `ChunkLeafVolume`.
 */
export const stampWorldTreeBlocks = (
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  scratch?: ChunkColumnScratch,
): ChunkLeafVolume => {
  const lv = createEmptyLeafVolume(vol);
  const entries = getChunkBlockProps(product, vol.originX, vol.originZ);
  if (entries.length === 0) return lv;
  const seed = product.source.terrain.seed;
  const states: StampedEntryState[] = [];
  for (const entry of entries) states.push(stampEntrySolid(vol, entry, seed, scratch));
  for (const st of states) stampEntryLeaves(vol, lv, st, seed);
  return lv;
};

/** Horizon helper: stamps coarse distant forest canopy silhouettes directly into the horizon volume. */
export const stampHorizonTreeSilhouettes = (vol: ChunkVoxelVolume, product: WorldProduct): void => {
  const entries = getChunkBlockProps(product, vol.originX, vol.originZ);
  for (const e of entries) {
    if (
      e.variant !== 'oak' &&
      e.variant !== 'birch' &&
      e.variant !== 'conifer' &&
      e.variant !== 'palm'
    ) {
      continue;
    }
    const cx = Math.floor((e.bx - vol.originX) / vol.stepM);
    const cz = Math.floor((e.bz - vol.originZ) / vol.stepM);
    if (cx < 0 || cx >= vol.n || cz < 0 || cz >= vol.n) continue;
    const crownH = e.variant === 'conifer' ? 9 : 6;
    const ly = Math.min(vol.height - 1, Math.floor((e.groundY + crownH - vol.minY) / vol.stepY));
    if (ly >= 0) setVoxelLocal(vol, cx, ly, cz, MOSS_LAYER);
  }
};

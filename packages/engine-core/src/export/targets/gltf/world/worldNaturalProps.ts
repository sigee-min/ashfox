/**
 * Non-tree natural props fused into chunk voxels: boulders, fallen logs, shrubs and hedges.
 * Catalog trees stamp through `worldTreeStamp.ts`; this module owns everything else.
 */
import { atlasTileIndex, resolveAnyTileLayer } from './worldAtlas';
import { getLayerWorld, setVoxelWorld, type ChunkVoxelVolume } from './worldChunkVolume';
import type { ChunkColumnScratch } from './worldColumns';
import type { LeafBlockSpecies } from './worldLeafTex';
import { setLeafWorld, type ChunkLeafVolume } from './worldLeafVolume';
import type { BlockPropEntry } from './worldTreeIndex';

const DIRT_LAYER = atlasTileIndex('dirt');
const MOSS_LAYER = atlasTileIndex('moss');
const ROCK_LAYER = atlasTileIndex('alpine_rock');
const TERRACOTTA_LAYER = atlasTileIndex('terracotta');
const OAK_LOG_LAYER = resolveAnyTileLayer('arch_oak_log');
const MOSS_STONE_LAYER = resolveAnyTileLayer('arch_moss_brick');

const ORGANIC_GROUND_LAYERS: ReadonlySet<number> = new Set([
  atlasTileIndex('grass_top'),
  MOSS_LAYER,
  atlasTileIndex('snow_top'),
  atlasTileIndex('tundra_lichen'),
  resolveAnyTileLayer('grass_top_tropical'),
]);

/** Rotates a block offset by `steps` quarter turns about +Y. */
const rotXz = (dx: number, dz: number, steps: 0 | 1 | 2 | 3): readonly [number, number] => {
  if (steps === 1) return [dz, -dx];
  if (steps === 2) return [-dx, -dz];
  if (steps === 3) return [-dz, dx];
  return [dx, dz];
};

/** Flags a ground column as occupied so flora and ground cover skip it. */
export const markGroundOccupied = (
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
  layer: number,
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
    setVoxelWorld(vol, wx, wy, wz, layer);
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

/** Solid pass of one non-tree natural prop (boulder, fallen log, shrub/hedge ground flag). */
export const stampNaturalPropSolid = (
  vol: ChunkVoxelVolume,
  e: BlockPropEntry,
  hash: number,
  scratch?: ChunkColumnScratch,
): void => {
  if (e.variant === 'log') stampFallenLogSolid(vol, e, hash, scratch);
  else if (e.variant === 'rock') stampBoulderSolid(vol, e, hash, scratch);
  else if (e.variant === 'shrub' || e.variant === 'hedge') {
    markGroundOccupied(vol, scratch, e.bx, e.bz);
  }
};

/** Leaf pass of one shrub (a low mound, berries when the asset says so) or hedge (a row). */
export const stampNaturalPropLeaves = (
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  e: BlockPropEntry,
): void => {
  if (e.variant === 'hedge') {
    const [dx, dz] = rotXz(1, 0, e.rotSteps);
    for (let i = -1; i <= 1; i += 1) {
      setLeafWorld(vol, lv, e.bx + dx * i, e.groundY, e.bz + dz * i, 'shrub', e.groundY);
      setLeafWorld(vol, lv, e.bx + dx * i, e.groundY + 1, e.bz + dz * i, 'shrub', e.groundY);
    }
    return;
  }
  if (e.variant !== 'shrub') return;
  const sp: LeafBlockSpecies = e.berries ? 'berry' : 'shrub';
  for (let dz = -1; dz <= 1; dz += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      if (Math.abs(dx) + Math.abs(dz) > 1) continue;
      setLeafWorld(vol, lv, e.bx + dx, e.groundY, e.bz + dz, sp, e.groundY);
    }
  }
  setLeafWorld(vol, lv, e.bx, e.groundY + 1, e.bz, sp, e.groundY);
};

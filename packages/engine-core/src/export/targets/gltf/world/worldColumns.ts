import { sourceTable } from './surfaceRegistry';
import { WATER_FLUSH_OFFSET, waterSurface } from '../../../../compiler/world/waterSurface';
import { columnTopHeight, columnGridIndex } from '../../../../compiler/world/columnTop';
import { lodColumnCentre } from '../../../../compiler/world/columnGrid';
export { columnGridIndex } from '../../../../compiler/world/columnTop';
export { worldLod0ColumnGrid, lodColumnCentre } from '../../../../compiler/world/columnGrid';
export { WATER_FLUSH_OFFSET } from '../../../../compiler/world/waterSurface';
import type { WorldHeightfield, WorldProduct } from '../../../../compiler/world/contract';
import { fbm2d } from '../../../../math/noise';
import { visitNearest } from '../../../../textures/procedural/cutout';
import {
  classifyWaterBand,
  ROAD_CROSS_SECTION_MIN_MASK,
  resolveTerrainOrRoadCell,
  tileResult,
  worldWaterBands,
  type CellSurfaceResult,
  type SurfaceBlock,
} from './worldSurfaceTable';
import { effectiveRoadMask } from '../../../../compiler/world/corridorClearance';

type Profile = WorldHeightfield['biomeProfiles'][number];
const waterDistances = new WeakMap<WorldHeightfield, Float64Array>();
const DITHER_OFFSETS: readonly (readonly [number, number])[] = [
  [3, 0],
  [-3, 0],
  [0, 3],
  [0, -3],
];

const distanceToWater = (hf: WorldHeightfield, i: number) => {
  let values = waterDistances.get(hf);
  if (!values) {
    const n = hf.gridSize;
    values = new Float64Array(n * n);
    const any = visitNearest(
      n,
      (j) => hf.waterLevel[j]! > hf.heights[j]! + 0.05,
      (a, b) => {
        values![a] =
          hf.cellSize * Math.hypot((a % n) - (b % n), Math.floor(a / n) - Math.floor(b / n));
      },
    );
    if (!any) values.fill(Infinity);
    waterDistances.set(hf, values);
  }
  return values[i]!;
};

const within = (range: readonly number[] | undefined, value: number) =>
  !range || (value >= range[0]! && value <= range[1]!);

const terrainTile = (profile: Profile, hf: WorldHeightfield, i: number, block: SurfaceBlock) => {
  const { rules, start } = profile;
  const river = hf.riverMask[i]!;
  const first = start && (river <= start.river[0] || river >= start.river[1]) ? start.skip : 0;
  if (first === rules.length - 1) return rules[first]!.tile;
  const { wx, wz, y, seed } = block;
  const detail = Math.min(1, Math.max(0, fbm2d(wx * 0.08, wz * 0.08, seed + 719, 2) * 0.5 + 0.5));
  const patch = fbm2d(wx * 0.03, wz * 0.03, seed + 311, 2);
  const strata = profile.grain
    ? Math.sin((y + patch * 5.5) * 0.42) + 0.45 * Math.cos((y - detail * 3) * 0.19)
    : 0;
  const ny = Math.max(0.01, hf.normals[i * 3 + 1]!);
  const alt = y + 1 - hf.seaLevel;
  for (let n = first; n < rules.length; n++) {
    const { tile, when: r } = rules[n]!;
    if (!r) return tile;
    if (
      ny < (r.normal_below ?? Infinity) &&
      ny >= (r.normal_min ?? -Infinity) &&
      river >= (r.river_min ?? -Infinity) &&
      alt > (r.altitude_above ?? -Infinity) &&
      alt < (r.altitude_below ?? Infinity) &&
      alt <= (r.altitude_max ?? Infinity) &&
      patch > (r.noise_above ?? -Infinity) &&
      patch < (r.noise_below ?? Infinity) &&
      detail > (r.detail_above ?? -Infinity) &&
      strata > (r.strata_above ?? -Infinity) &&
      strata < (r.strata_below ?? Infinity) &&
      within(r.height, alt) &&
      within(r.noise, patch) &&
      within(r.moisture, hf.moisture[i]!) &&
      (!r.slope || within(r.slope, (Math.acos(Math.min(1, ny)) * 180) / Math.PI)) &&
      (!r.distance_to_water || within(r.distance_to_water, distanceToWater(hf, i)))
    )
      return tile;
  }
  throw new Error('Missing terrain fallback in ' + profile.id);
};

const resolveColumnSurface = (
  hf: WorldHeightfield,
  idx: number,
  block: SurfaceBlock,
): CellSurfaceResult => {
  const rawBiome = hf.biomes[idx]!;
  const roadVal = effectiveRoadMask(hf.roadMask, idx, ROAD_CROSS_SECTION_MIN_MASK);
  if (roadVal >= ROAD_CROSS_SECTION_MIN_MASK) {
    const strip = hf.roadTiles?.[idx];
    if (strip && strip.code === hf.roadSurface[idx]) return tileResult(strip.tile, true);
    const resolved = resolveTerrainOrRoadCell(
      hf.roadBindings,
      hf.biomeProfiles[rawBiome]!,
      roadVal,
      hf.roadSurface[idx]!,
    );
    if (resolved.isRoad) return resolved;
  }
  let dithered = rawBiome;
  if (hf.gridSize >= 16 && roadVal < 0.14) {
    const gx = idx % hf.gridSize;
    const gz = (idx - gx) / hf.gridSize;
    const maxG = hf.gridSize - 1;
    let diffBiome = -1;
    let diffCount = 0;
    for (const [ox, oz] of DITHER_OFFSETS) {
      const nb =
        hf.biomes[
          Math.max(0, Math.min(maxG, gz + oz)) * hf.gridSize + Math.max(0, Math.min(maxG, gx + ox))
        ]!;
      if (nb !== rawBiome) {
        diffBiome = nb;
        diffCount += 1;
      }
    }
    if (diffCount > 0 && diffBiome >= 0) {
      const s = ((block.seed + 4099) | 0) & 1023;
      const f =
        (0.06711056 * Math.floor(block.wx) + 0.00583715 * Math.floor(block.wz) + s * 0.0009765625) %
        1;
      const g = (52.9829189 * (f < 0 ? f + 1 : f)) % 1;
      if ((g < 0 ? g + 1 : g) < diffCount * 0.11) dithered = diffBiome;
    }
  }
  const profile = hf.biomeProfiles[dithered]!;
  const tile = terrainTile(profile, hf, idx, block);
  return tile === profile.base ? { tile, slot: profile.slot, isRoad: false } : tileResult(tile);
};

export interface ChunkColumnScratch {
  capacity: number;
  heights: Float32Array;
  biomes: Uint8Array;
  tiles: Uint16Array;
  slots: Uint16Array;
  flags: Uint8Array;
  keys: Uint32Array;
  waterTops: Float32Array;
  visited: Uint8Array;
  waterBands: Int8Array;
  /** World seed of the last fill: the block hash input next to integer world coordinates. */
  seed: number;
}

const PORTAL_CELL_FLAG = 1;
const SKYLIGHT_CELL_FLAG = 4;
export const PORTAL_OR_SKYLIGHT_FLAG = PORTAL_CELL_FLAG | SKYLIGHT_CELL_FLAG;
export const ROAD_CELL_FLAG = 2;

export const ensureChunkColumnScratch = (
  current: ChunkColumnScratch | null,
  cellCount: number,
): ChunkColumnScratch => {
  if (current && current.capacity >= cellCount) return current;
  // Volume stamping samples one halo column immediately after the core grid.
  const capacity = cellCount + 1;
  return {
    capacity: cellCount,
    heights: new Float32Array(capacity),
    biomes: new Uint8Array(capacity),
    tiles: new Uint16Array(capacity),
    slots: new Uint16Array(capacity),
    flags: new Uint8Array(capacity),
    keys: new Uint32Array(capacity),
    waterTops: new Float32Array(capacity),
    visited: new Uint8Array(capacity),
    waterBands: new Int8Array(capacity),
    seed: 0,
  };
};

/** Whether a resolved column (quantized top, resolved water level) carries a water surface. */
export const isWetColumn = (height: number, waterLevel: number): boolean =>
  waterLevel >= height + WATER_FLUSH_OFFSET - 1e-4;

/**
 * QA colour band of a resolved column (-1 = dry). Wetness is the column rule above; the band
 * comes from the full-resolution `worldWaterBands` grid, so the QA map agrees across chunks. A
 * column the quantized top leaves wet where the raw grid is dry is a shallow margin. The GLB
 * water mesh carries no band: engines shade depth.
 */
const resolveColumnWaterBand = (
  hf: WorldProduct['heightfield'],
  idx: number,
  height: number,
  waterLevel: number,
): number => {
  if (!isWetColumn(height, waterLevel)) return -1;
  const band = worldWaterBands(hf)[idx]!;
  return band >= 0 ? band : classifyWaterBand(waterLevel - height, true);
};

interface VoxelColumnSample {
  /** Heightfield grid index of the column. */
  readonly idx: number;
  /** Quantized terrain top. */
  readonly height: number;
  /** Resolved water surface, or the dry sentinel; test with `isWetColumn`. */
  readonly waterLevel: number;
  /** Water colour band, or -1 when the column is dry. */
  readonly band: number;
}

/** Samples the grid cell, quantized terrain top and water level of the column at a world position. */
export const sampleVoxelColumnWater = (
  product: WorldProduct,
  wx: number,
  wz: number,
): VoxelColumnSample => {
  const hf = product.heightfield;
  const idx = columnGridIndex(hf, wx, wz);
  const height = columnTopHeight(hf, idx, wx, wz);
  const waterLevel = waterSurface(hf.waterLevel[idx]!, height, null);
  return {
    idx,
    height,
    waterLevel,
    band: resolveColumnWaterBand(hf, idx, height, waterLevel),
  };
};

/**
 * Top block height of the `stepM`-wide column that contains (wx, wz): the height the chunk LOD
 * meshed at `stepM` that owns the point shows there. It equals `fillChunkColumnScratch`.
 */
export const lodColumnHeight = (
  hf: WorldProduct['heightfield'],
  wx: number,
  wz: number,
  stepM: number,
): number => {
  const cx = lodColumnCentre(hf, wx, stepM);
  const cz = lodColumnCentre(hf, wz, stepM);
  return columnTopHeight(hf, columnGridIndex(hf, cx, cz), cx, cz);
};

/**
 * Fills cell `cellIdx` of `scratch` with the voxel column centred at world (wx, wz): the same
 * column `fillChunkColumnScratch` writes for a mesh cell centred there.
 */
export const writeColumnSample = (
  product: WorldProduct,
  scratch: ChunkColumnScratch,
  cellIdx: number,
  wx: number,
  wz: number,
): void => {
  const hf = product.heightfield;
  const seed = product.source?.terrain.seed ?? 0;
  scratch.seed = seed;
  writeSingleColumnScratch(product, seed, scratch, cellIdx, columnGridIndex(hf, wx, wz), wx, wz);
};

const writeSingleColumnScratch = (
  product: WorldProduct,
  seed: number,
  scratch: ChunkColumnScratch,
  cellIdx: number,
  idx: number,
  wx: number,
  wz: number,
): void => {
  const hf = product.heightfield;
  const h = columnTopHeight(hf, idx, wx, wz);
  const rawBiome = hf.biomes[idx]!;

  const { tile, slot, topRot90 } = resolveColumnSurface(hf, idx, {
    wx,
    wz,
    y: h - 1,
    seed,
  });
  scratch.heights[cellIdx] = h;
  scratch.biomes[cellIdx] = rawBiome;
  const { index } = sourceTable(product);
  const slotIdx = index(slot);
  scratch.tiles[cellIdx] = tile === slot ? slotIdx : index(tile);
  scratch.slots[cellIdx] = slotIdx;
  const mask = hf.cavePortalMask[idx]!;
  scratch.flags[cellIdx] =
    ((mask & 1) !== 0 ? PORTAL_CELL_FLAG : 0) |
    (hf.roadMask[idx]! >= 0.6 ? ROAD_CELL_FLAG : 0) |
    ((mask & 2) !== 0 ? SKYLIGHT_CELL_FLAG : 0) |
    (topRot90 ? 16 : 0);
  // Cells merge only when they render the same atlas slot: no light or tint is baked per vertex,
  // so the slot (which carries the tile index) is the whole surface identity.
  scratch.keys[cellIdx] = slotIdx;
  const waterLevel = waterSurface(hf.waterLevel[idx]!, h, null);
  scratch.waterTops[cellIdx] = waterLevel;
  scratch.waterBands[cellIdx] = resolveColumnWaterBand(hf, idx, h, waterLevel);
};

/** Fills parallel typed column arrays and atlas-slot merge keys for a voxel chunk. */
export const fillChunkColumnScratch = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  stepM: number,
  n: number,
  scratch: ChunkColumnScratch,
): void => {
  const hf = product.heightfield;
  const seed = product.source?.terrain.seed ?? 0;
  scratch.seed = seed;
  for (let lz = 0; lz < n; lz += 1) {
    const wz = originZ + (lz + 0.5) * stepM;
    const cellRow = lz * n;
    for (let lx = 0; lx < n; lx += 1) {
      const wx = originX + (lx + 0.5) * stepM;
      writeSingleColumnScratch(
        product,
        seed,
        scratch,
        cellRow + lx,
        columnGridIndex(hf, wx, wz),
        wx,
        wz,
      );
    }
  }
};

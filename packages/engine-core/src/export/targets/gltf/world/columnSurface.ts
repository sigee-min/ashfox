import { WORLD_BIOME_IDS, type WorldHeightfield } from '../../../../compiler/world/contract';
import {
  type SurfaceBlock,
  type CellSurfaceResult,
  ROAD_CROSS_SECTION_MIN_MASK,
  DEFAULT_BIOME_IDX,
  resolveTerrainOrRoadCell,
  pickShoreOrGeologyTile,
  tileResult,
} from './worldSurfaceTable';

const blueNoiseHash01 = (ix: number, iz: number, seed: number): number => {
  const s = ((seed | 0) & 1023) * 0.0009765625;
  const f = (0.06711056 * ix + 0.00583715 * iz + s) % 1;
  const frac = f < 0 ? f + 1 : f;
  const g = (52.9829189 * frac) % 1;
  return g < 0 ? g + 1 : g;
};

const DITHER_OFFSETS: readonly (readonly [number, number])[] = [
  [3, 0],
  [-3, 0],
  [0, 3],
  [0, -3],
];

const ditherNeighborBiome = (
  hf: WorldHeightfield,
  idx: number,
  rawBiome: number,
  block: SurfaceBlock,
): number => {
  if (hf.gridSize < 16 || hf.roadMask[idx]! >= 0.14) return rawBiome;
  const gx = idx % hf.gridSize;
  const gz = (idx - gx) / hf.gridSize;
  const maxG = hf.gridSize - 1;
  let diffBiome = -1;
  let diffCount = 0;
  for (const [ox, oz] of DITHER_OFFSETS) {
    const nx = Math.max(0, Math.min(maxG, gx + ox));
    const nz = Math.max(0, Math.min(maxG, gz + oz));
    const nb = hf.biomes[nz * hf.gridSize + nx]!;
    if (nb !== rawBiome) {
      diffBiome = nb;
      diffCount += 1;
    }
  }
  if (diffCount === 0 || diffBiome < 0) return rawBiome;
  const bn = blueNoiseHash01(Math.floor(block.wx), Math.floor(block.wz), block.seed + 4099);
  return bn < diffCount * 0.11 ? diffBiome : rawBiome;
};

/** Resolves a terrain column's surface tile via road cross-section, geology strata, and blue-noise dithering. */
export const resolveColumnSurface = (
  hf: WorldHeightfield,
  idx: number,
  block: SurfaceBlock,
): CellSurfaceResult => {
  const rawBiome = hf.biomes[idx]!;
  const roadVal = hf.roadMask[idx]!;
  if (roadVal >= ROAD_CROSS_SECTION_MIN_MASK) {
    const safeRoad = rawBiome < WORLD_BIOME_IDS.length ? rawBiome : DEFAULT_BIOME_IDX;
    const resolved = resolveTerrainOrRoadCell(safeRoad, roadVal, hf.roadSurface[idx]!, block);
    if (resolved.isRoad) return resolved;
  }
  const dithered = ditherNeighborBiome(hf, idx, rawBiome, block);
  const safeBiome = dithered < WORLD_BIOME_IDS.length ? dithered : DEFAULT_BIOME_IDX;
  const ny = hf.normals ? Math.max(0.01, hf.normals[idx * 3 + 1]!) : 1;
  const alt = block.y + 1 - (hf.seaLevel ?? 0);
  const geoTile = pickShoreOrGeologyTile(
    WORLD_BIOME_IDS[safeBiome]!,
    hf.riverMask[idx]!,
    ny,
    alt,
    block,
  );
  return geoTile ? tileResult(geoTile, false) : resolveTerrainOrRoadCell(safeBiome, 0, 0, block);
};

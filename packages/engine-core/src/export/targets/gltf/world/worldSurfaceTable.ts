import type { RoadBindings } from '../../../../compiler/world/biomeProfiles';
import { roadSurfaceAt } from '../../../../compiler/world/roadSurface';
import type { WorldHeightfield } from '../../../../compiler/world/contract';

/**
 * Water surface colour bands (shore foam, shallow, mid, deep) of the QA map renders. The GLB water
 * mesh carries no vertex colour: engines shade depth themselves.
 */
export const WATER_BANDS: readonly (readonly [number, number, number])[] = [
  [0.76, 0.92, 0.96],
  [0.22, 0.68, 0.72],
  [0.14, 0.45, 0.66],
  [0.08, 0.24, 0.48],
];

/** Band index for a water column, or -1 when the column is dry. */
const classifyWaterCell = (
  heights: Float32Array,
  waterTops: Float32Array,
  n: number,
  x: number,
  z: number,
): number => {
  const idx = z * n + x;
  const h = heights[idx]!;
  const wt = waterTops[idx]!;
  if (wt <= h + 0.05) return -1;
  const depth = Math.max(0, wt - h);
  const shoreNeighbor =
    (x > 0 && waterTops[idx - 1]! <= heights[idx - 1]!) ||
    (x + 1 < n && waterTops[idx + 1]! <= heights[idx + 1]!) ||
    (z > 0 && waterTops[idx - n]! <= heights[idx - n]!) ||
    (z + 1 < n && waterTops[idx + n]! <= heights[idx + n]!);
  return classifyWaterBand(depth, shoreNeighbor);
};

const WATER_BAND_GRIDS = new WeakMap<WorldHeightfield, Int8Array>();

/**
 * Water band per heightfield cell (-1 = dry), classified once on the full-resolution grid.
 * The single authority for water wetness and colour: GLB chunk columns, the QA map and the
 * QA perspective view all read it instead of reclassifying their own resampled data.
 */
export const worldWaterBands = (hf: WorldHeightfield): Int8Array => {
  const cached = WATER_BAND_GRIDS.get(hf);
  if (cached) return cached;
  const n = hf.gridSize;
  const bands = new Int8Array(n * n);
  for (let z = 0; z < n; z += 1) {
    for (let x = 0; x < n; x += 1) {
      bands[z * n + x] = classifyWaterCell(hf.heights, hf.waterLevel, n, x, z);
    }
  }
  WATER_BAND_GRIDS.set(hf, bands);
  return bands;
};

export const classifyWaterBand = (depth: number, shore: boolean): number => {
  if (shore && depth <= 2) return 0;
  if (depth <= 3.5) return 1;
  if (depth <= 10) return 2;
  return 3;
};

export const ROAD_CROSS_SECTION_MIN_MASK = 0.36;

const classifyRoadCrossSection = (
  bindings: RoadBindings,
  roadMaskVal: number,
  roadSurfaceIdx: number,
): { readonly tile: string; readonly topRot90: boolean } | null => {
  const profile = roadSurfaceAt(roadSurfaceIdx).section;
  if (roadMaskVal >= profile.coreMin) {
    return {
      tile: 'base' in profile ? profile.coreTile : bindings[profile.coreTile],
      topRot90: profile.topRot90 === true,
    };
  }
  if (roadMaskVal >= ROAD_CROSS_SECTION_MIN_MASK) {
    return {
      tile: 'base' in profile ? profile.edgeTile : bindings[profile.edgeTile],
      topRot90: false,
    };
  }
  return null;
};

/** The surface block a column resolves: its world x/z, the integer top block y and the seed. */
export interface SurfaceBlock {
  readonly wx: number;
  readonly wz: number;
  readonly y: number;
  readonly seed: number;
}

export interface CellSurfaceResult {
  readonly tile: string;
  readonly slot: string;
  readonly isRoad: boolean;
  /** True when the top-face texture UV should rotate 90° (E-W oriented road paint). */
  readonly topRot90?: boolean;
}

/** Maximum depth (blocks below top layer) that risers display `midLayer` before switching to `deepLayer`. */
export const STRATA_MID_DEPTH = 3;

export const tileResult = (tile: string, isRoad = false, topRot90 = false): CellSurfaceResult => {
  return { tile, slot: tile, isRoad, ...(topRot90 ? { topRot90 } : {}) };
};

export const resolveTerrainOrRoadCell = (
  bindings: RoadBindings,
  profile: WorldHeightfield['biomeProfiles'][number],
  roadMaskVal: number,
  roadSurfaceIdx: number,
): CellSurfaceResult => {
  if (roadMaskVal >= ROAD_CROSS_SECTION_MIN_MASK) {
    const classified = classifyRoadCrossSection(bindings, roadMaskVal, roadSurfaceIdx);
    if (classified) return tileResult(classified.tile, true, classified.topRot90);
  }
  return { tile: profile.base, slot: profile.slot, isRoad: false };
};

import {
  WORLD_SCATTER_EXCLUDE_TAGS,
  type WorldScatterExcludeTag,
  type WorldScatterSpec,
} from '../../project/world/contract';
import { createLazyValue } from '../../lazy';
import {
  corridorLevelsAt,
  isCorridorFloraCleared,
  isCorridorHardProtected,
} from './corridorClearance';
import type { WorldCompiledRoad, WorldLandUse } from './contract';
import { distPointToSeg } from './footprint';
import { sampleGridBilinear } from './noise';
import { worldGridIndex } from './walkability';

/**
 * Vertical separation (metres) for deck corridors. Queries whose `queryY` differs from a bridge
 * deck's elevation by at least this distance are unaffected by that deck's corridor footprint.
 */
const DECK_VERTICAL_SEPARATION_M = 3;

const CLIFF_NORMAL_Y_LIMIT = 0.78;
const SHORE_WET_RIVER_MASK = 0.12;
const SHORE_WATER_MARGIN_M = 0.1;
const INF_DIST = 1e9;
const SCATTER_EXCLUDE_TAG_SET: ReadonlySet<string> = new Set(WORLD_SCATTER_EXCLUDE_TAGS);

type FieldInterval = readonly [number, number];

interface SpatialFieldHeightfield {
  readonly size: number;
  readonly gridSize: number;
  readonly cellSize: number;
  readonly seaLevel: number;
  readonly heights: Float32Array;
  readonly normals: Float32Array;
  readonly riverMask: Float32Array;
  readonly waterLevel: Float32Array;
  readonly cavePortalMask: Uint8Array;
  /** Optional upstream S1 clearance mask WeakMap key (`product.heightfield.roadMask`). */
  readonly roadMask?: Float32Array;
}

interface SpatialFieldInput {
  readonly heightfield: SpatialFieldHeightfield;
  readonly roads: readonly WorldCompiledRoad[];
  readonly landUseAt?: (wx: number, wz: number) => WorldLandUse;
}

interface RoadBoundsRecord {
  readonly road: WorldCompiledRoad;
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
  readonly halfWidth: number;
}

export interface ClearanceSample {
  readonly hardProtected: boolean;
  readonly floraCleared: boolean;
  readonly hasDeckAtLevel: boolean;
  readonly hasGroundCorridor: boolean;
  readonly levelCount: number;
}

export interface WorldSpatialFieldView {
  /**
   * Signed distance (metres) to the nearest corridor boundary (`< 0` inside paved carriageway,
   * `0` on boundary, `> 0` outside). Returns `Infinity` when no matching corridor exists.
   * Pass `queryY` to separate elevated bridge decks from ground-level queries.
   */
  readonly corridorDistM: (wx: number, wz: number, queryY?: number) => number;
  /**
   * Signed distance (metres) to the nearest wet↔dry shoreline (`> 0` inland dry, `0` shoreline,
   * `< 0` offshore wet). Handles bays, islands, rivers, lakes, and interior holes. Returns
   * `Infinity` when the grid has no wet cells and `-Infinity` when it has no dry cells.
   */
  readonly coastDistM: (wx: number, wz: number) => number;
  /** Dimensionless terrain slope ratio (`tan(theta) = sqrt(nx^2+nz^2)/ny`). */
  readonly slopeAt: (wx: number, wz: number) => number;
  /** Bilinear terrain elevation in metres. */
  readonly elevationAt: (wx: number, wz: number) => number;
  /** Upstream S1 corridor clearance state at `(wx, wz)` (no duplicate clearance grid). */
  readonly clearanceAt: (wx: number, wz: number, queryY?: number) => ClearanceSample;
  /** Evaluates whether `(wx, wz)` carries a given semantic exclusion tag. */
  readonly hasMaskTag: (
    tag: WorldScatterExcludeTag,
    wx: number,
    wz: number,
    queryY?: number,
  ) => boolean;
}

const isWetGridCell = (hf: SpatialFieldHeightfield, idx: number): boolean => {
  const h = hf.heights[idx]!;
  return (
    h <= hf.seaLevel ||
    hf.riverMask[idx]! >= SHORE_WET_RIVER_MASK ||
    hf.waterLevel[idx]! >= h - SHORE_WATER_MARGIN_M
  );
};

const computeRoadRecords = (roads: readonly WorldCompiledRoad[]): readonly RoadBoundsRecord[] =>
  roads
    .filter((r) => r.points.length > 0 && r.routeKind !== 'ferry')
    .map((road) => {
      const halfWidth = Math.max(0, road.width * 0.5);
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const [x, , z] of road.points) {
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minZ = Math.min(minZ, z);
        maxZ = Math.max(maxZ, z);
      }
      return { road, minX, maxX, minZ, maxZ, halfWidth };
    });

const aabbDist = (
  wx: number,
  wz: number,
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
): number => {
  const dx = wx < minX ? minX - wx : wx > maxX ? wx - maxX : 0;
  const dz = wz < minZ ? minZ - wz : wz > maxZ ? wz - maxZ : 0;
  return Math.hypot(dx, dz);
};

const segmentDistAndY = (
  wx: number,
  wz: number,
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): readonly [number, number] => {
  const vx = b[0] - a[0];
  const vz = b[2] - a[2];
  const lenSq = vx * vx + vz * vz;
  if (lenSq <= 1e-8) return [Math.hypot(wx - a[0], wz - a[2]), a[1]];
  const t = Math.max(0, Math.min(1, ((wx - a[0]) * vx + (wz - a[2]) * vz) / lenSq));
  return [distPointToSeg(wx, wz, a[0], a[2], b[0], b[2]), a[1] + (b[1] - a[1]) * t];
};

const isNearDeckLevel = (queryY: number | undefined, segY: number): boolean =>
  queryY === undefined || Math.abs(queryY - segY) < DECK_VERTICAL_SEPARATION_M;

interface CoastEdtState {
  readonly n: number;
  readonly dxGrid: Int16Array;
  readonly dzGrid: Int16Array;
  readonly dSq: Float32Array;
}

const isShoreBoundary = (wet: Uint8Array, n: number, gx: number, gz: number): boolean => {
  const me = wet[gz * n + gx]!;
  return (
    (gx > 0 && wet[gz * n + gx - 1] !== me) ||
    (gx + 1 < n && wet[gz * n + gx + 1] !== me) ||
    (gz > 0 && wet[(gz - 1) * n + gx] !== me) ||
    (gz + 1 < n && wet[(gz + 1) * n + gx] !== me)
  );
};

const relaxEdt = (
  state: CoastEdtState,
  idx: number,
  nx: number,
  nz: number,
  ox: number,
  oz: number,
): void => {
  const nIdx = nz * state.n + nx;
  if (state.dSq[nIdx]! >= state.dSq[idx]!) return;
  const cx = state.dxGrid[nIdx]! + ox;
  const cz = state.dzGrid[nIdx]! + oz;
  const cd = cx * cx + cz * cz;
  if (cd < state.dSq[idx]!) {
    state.dSq[idx] = cd;
    state.dxGrid[idx] = cx;
    state.dzGrid[idx] = cz;
  }
};

const sweepEdtNeighbors = (
  state: CoastEdtState,
  gx: number,
  gz: number,
  offsets: readonly (readonly [number, number])[],
): void => {
  const { n } = state;
  const idx = gz * n + gx;
  for (const [ox, oz] of offsets) {
    const nx = gx - ox;
    const nz = gz - oz;
    if (nx >= 0 && nx < n && nz >= 0 && nz < n) relaxEdt(state, idx, nx, nz, ox, oz);
  }
};

const FWD_EDT_OFFSETS: readonly (readonly [number, number])[] = [
  [1, 0],
  [0, 1],
  [1, 1],
  [-1, 1],
];
const BWD_EDT_OFFSETS: readonly (readonly [number, number])[] = [
  [-1, 0],
  [0, -1],
  [-1, -1],
  [1, -1],
];

/**
 * Computes a signed Euclidean distance field (in metres) to the wet↔dry shoreline using a
 * two-pass 8-neighbor vector propagation (dead-reckoning) transform in `O(gridSize^2)`.
 */
const buildSignedCoastField = (
  hf: SpatialFieldHeightfield,
): { readonly dist: Float32Array; readonly uniform?: number } => {
  const n = hf.gridSize;
  const total = n * n;
  const wet = new Uint8Array(total);
  let wetCount = 0;
  for (let i = 0; i < total; i += 1) {
    if (isWetGridCell(hf, i)) {
      wet[i] = 1;
      wetCount += 1;
    }
  }
  if (wetCount === 0) return { dist: new Float32Array(0), uniform: Infinity };
  if (wetCount === total) return { dist: new Float32Array(0), uniform: -Infinity };

  const state: CoastEdtState = {
    n,
    dxGrid: new Int16Array(total),
    dzGrid: new Int16Array(total),
    dSq: new Float32Array(total).fill(INF_DIST * INF_DIST),
  };
  for (let gz = 0; gz < n; gz += 1) {
    for (let gx = 0; gx < n; gx += 1) {
      if (isShoreBoundary(wet, n, gx, gz)) state.dSq[gz * n + gx] = 0;
    }
  }
  for (let gz = 0; gz < n; gz += 1) {
    for (let gx = 0; gx < n; gx += 1) sweepEdtNeighbors(state, gx, gz, FWD_EDT_OFFSETS);
  }
  for (let gz = n - 1; gz >= 0; gz -= 1) {
    for (let gx = n - 1; gx >= 0; gx -= 1) sweepEdtNeighbors(state, gx, gz, BWD_EDT_OFFSETS);
  }
  const dist = new Float32Array(total);
  for (let i = 0; i < total; i += 1) {
    const m = Math.sqrt(state.dSq[i]!) * hf.cellSize;
    dist[i] = wet[i] ? -m : m;
  }
  return { dist };
};

/** Validates a closed `[min, max]` interval authored in `.ashfox`. */
const assertValidInterval = (interval: FieldInterval, label: string): void => {
  const [lo, hi] = interval;
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo > hi) {
    throw new Error(`${label} interval [${lo}, ${hi}] is invalid (require finite min <= max)`);
  }
};

/** Validates every S3 numeric constraint attached to a scatter rule. */
export const validateScatterFieldConstraints = (rule: WorldScatterSpec): void => {
  if (rule.corridorBand) assertValidInterval(rule.corridorBand, `${rule.name}.corridor_band`);
  if (rule.coastBand) assertValidInterval(rule.coastBand, `${rule.name}.coast_band`);
  if (rule.slopeRange) assertValidInterval(rule.slopeRange, `${rule.name}.slope_range`);
  if (rule.elevationRange) assertValidInterval(rule.elevationRange, `${rule.name}.elevation_range`);
  if (rule.alongEdge) {
    const [offset, step] = rule.alongEdge;
    if (!Number.isFinite(offset)) {
      throw new Error(`${rule.name}.along_edge offset must be finite (got ${offset})`);
    }
    if (!Number.isFinite(step) || step <= 0) {
      throw new Error(`${rule.name}.along_edge step must be positive and finite (got ${step})`);
    }
  }
  if (rule.inset !== undefined && (!Number.isFinite(rule.inset) || rule.inset < 0)) {
    throw new Error(`${rule.name}.inset must be non-negative and finite (got ${rule.inset})`);
  }
  if (rule.inset !== undefined && rule.along !== 'road' && !rule.alongEdge) {
    throw new Error(`${rule.name}.inset requires along = road or along_edge`);
  }
  if (
    rule.poissonSpacing !== undefined &&
    (!Number.isFinite(rule.poissonSpacing) || rule.poissonSpacing <= 0)
  ) {
    throw new Error(
      `${rule.name}.poisson_spacing must be positive and finite (got ${rule.poissonSpacing})`,
    );
  }
  if (rule.excludeMask) {
    for (const tag of rule.excludeMask) {
      if (!SCATTER_EXCLUDE_TAG_SET.has(tag)) {
        throw new Error(`${rule.name}.exclude_mask has unknown tag "${tag}"`);
      }
    }
  }
};

const inInterval = (value: number, interval: FieldInterval): boolean =>
  value >= interval[0] && value <= interval[1];

const clearanceOfCell = (
  roadMask: Float32Array | undefined,
  idx: number,
  queryY?: number,
): ClearanceSample => {
  if (!roadMask) {
    return {
      hardProtected: false,
      floraCleared: false,
      hasDeckAtLevel: false,
      hasGroundCorridor: false,
      levelCount: 0,
    };
  }
  const levels = corridorLevelsAt(roadMask, idx);
  const hasGroundCorridor = levels.some((l) => l.ownerId === 'ground');
  const hasDeckAtLevel = levels.some(
    (l) => l.ownerId !== 'ground' && isNearDeckLevel(queryY, l.level),
  );
  const hardProtected = isCorridorHardProtected(roadMask, idx) || hasDeckAtLevel;
  return {
    hardProtected,
    floraCleared: isCorridorFloraCleared(roadMask, idx) || hasDeckAtLevel,
    hasDeckAtLevel,
    hasGroundCorridor,
    levelCount: levels.length,
  };
};

const recordCorridorDist = (
  rec: RoadBoundsRecord,
  wx: number,
  wz: number,
  queryY: number | undefined,
  best: number,
): number => {
  if (aabbDist(wx, wz, rec.minX, rec.maxX, rec.minZ, rec.maxZ) - rec.halfWidth >= best) {
    return best;
  }
  const pts = rec.road.points;
  if (pts.length === 1) {
    const p = pts[0]!;
    return isNearDeckLevel(queryY, p[1])
      ? Math.min(best, Math.hypot(wx - p[0], wz - p[2]) - rec.halfWidth)
      : best;
  }
  for (let i = 1; i < pts.length; i += 1) {
    const [d, segY] = segmentDistAndY(wx, wz, pts[i - 1]!, pts[i]!);
    const signed = d - rec.halfWidth;
    if (signed < best && isNearDeckLevel(queryY, segY)) best = signed;
  }
  return best;
};

const evalCorridorDist = (
  roadRecords: readonly RoadBoundsRecord[],
  wx: number,
  wz: number,
  queryY?: number,
): number => {
  let best = Infinity;
  for (const rec of roadRecords) best = recordCorridorDist(rec, wx, wz, queryY, best);
  return best;
};

const evalMaskTag = (
  tag: WorldScatterExcludeTag,
  wx: number,
  wz: number,
  queryY: number | undefined,
  hf: SpatialFieldHeightfield,
  corridorDistM: (wx: number, wz: number, queryY?: number) => number,
  coastDistM: (wx: number, wz: number) => number,
  landUseAt: ((wx: number, wz: number) => WorldLandUse) | undefined,
): boolean => {
  const idx = worldGridIndex(hf, wx, wz);
  switch (tag) {
    case 'corridor':
    case 'road':
    case 'paved':
      return (
        clearanceOfCell(hf.roadMask, idx, queryY).hardProtected ||
        corridorDistM(wx, wz, queryY) <= 0
      );
    case 'deck':
    case 'bridge':
      return clearanceOfCell(hf.roadMask, idx, queryY).hasDeckAtLevel;
    case 'flora':
    case 'vegetation':
      return clearanceOfCell(hf.roadMask, idx, queryY).floraCleared;
    case 'water':
    case 'wet':
    case 'shore':
      return coastDistM(wx, wz) <= 0;
    case 'coast':
      return coastDistM(wx, wz) <= 2;
    case 'cliff':
    case 'steep':
      return hf.normals[idx * 3 + 1]! < CLIFF_NORMAL_Y_LIMIT;
    case 'cave':
    case 'portal':
      return (hf.cavePortalMask[idx]! & 3) !== 0;
    case 'building':
      return landUseAt !== undefined && landUseAt(wx, wz) === 'building_footprint';
    case 'plaza':
      return landUseAt !== undefined && landUseAt(wx, wz) === 'village_plaza';
    case 'settlement':
    case 'village': {
      if (!landUseAt) return false;
      const lu = landUseAt(wx, wz);
      return lu !== 'wild' && lu !== 'water';
    }
    default: {
      const exhaustive: never = tag;
      throw new Error(`Unknown exclude_mask tag "${String(exhaustive)}"`);
    }
  }
};

/**
 * Constructs one bounded, world-space spatial field view shared across scatter selection,
 * validation, and auditing. Reads upstream S1 `corridorClearance` directly with zero duplicate
 * clearance grid buffers.
 */
export const createWorldSpatialFieldView = (input: SpatialFieldInput): WorldSpatialFieldView => {
  const { heightfield: hf, roads, landUseAt } = input;
  const roadRecords = computeRoadRecords(roads);
  const coastField = createLazyValue(() => buildSignedCoastField(hf));
  const elevationAt = (wx: number, wz: number): number =>
    sampleGridBilinear(hf.heights, hf.gridSize, hf.size, wx, wz);
  const slopeAt = (wx: number, wz: number): number => {
    const idx = worldGridIndex(hf, wx, wz);
    return (
      Math.hypot(hf.normals[idx * 3]!, hf.normals[idx * 3 + 2]!) /
      Math.max(1e-4, hf.normals[idx * 3 + 1]!)
    );
  };
  const corridorDistM = (wx: number, wz: number, queryY?: number): number =>
    evalCorridorDist(roadRecords, wx, wz, queryY);
  const coastDistM = (wx: number, wz: number): number => {
    const field = coastField();
    return field.uniform !== undefined
      ? field.uniform
      : sampleGridBilinear(field.dist, hf.gridSize, hf.size, wx, wz);
  };
  const clearanceAt = (wx: number, wz: number, queryY?: number): ClearanceSample =>
    clearanceOfCell(hf.roadMask, worldGridIndex(hf, wx, wz), queryY);
  const hasMaskTag = (
    tag: WorldScatterExcludeTag,
    wx: number,
    wz: number,
    queryY?: number,
  ): boolean => evalMaskTag(tag, wx, wz, queryY, hf, corridorDistM, coastDistM, landUseAt);
  return { corridorDistM, coastDistM, slopeAt, elevationAt, clearanceAt, hasMaskTag };
};

/**
 * Evaluates a scatter rule's typed spatial field constraints at `(wx, wz)`.
 * Returns the first violated constraint reason or `null` when admitted.
 */
export const checkScatterFieldConstraints = (
  view: WorldSpatialFieldView,
  rule: WorldScatterSpec,
  wx: number,
  wz: number,
  queryY?: number,
): string | null => {
  if (rule.corridorBand && !inInterval(view.corridorDistM(wx, wz, queryY), rule.corridorBand)) {
    return 'corridor_band';
  }
  if (rule.coastBand && !inInterval(view.coastDistM(wx, wz), rule.coastBand)) {
    return 'coast_band';
  }
  if (rule.slopeRange && !inInterval(view.slopeAt(wx, wz), rule.slopeRange)) {
    return 'slope_range';
  }
  if (rule.elevationRange && !inInterval(view.elevationAt(wx, wz), rule.elevationRange)) {
    return 'elevation_range';
  }
  if (rule.excludeMask) {
    for (const tag of rule.excludeMask) {
      if (view.hasMaskTag(tag, wx, wz, queryY)) return `exclude_mask:${tag}`;
    }
  }
  return null;
};

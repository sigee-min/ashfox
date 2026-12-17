import { forestTier } from '../../../../library/sdk/language/world';
import { bridgeDeckHeightAt, findBridgeDeckAt } from './roadCore';
import {
  WORLD_LAND_USE_KINDS,
  type WorldCompiledBridge,
  type WorldCompiledLane,
  type WorldCompiledSettlement,
  type WorldHeightfield,
  type WorldLandUse,
  type WorldLandUseMask,
  type WorldVillageExclusionMask,
  type WorldZ3VoxelBlock,
} from './contract';
import { type Growth, resolveTreeAsset, treeCrownRadiusM } from './flora';
import {
  distToPlacementBox,
  isPointInPlacement,
  placementBounds,
  type PlacementBox,
} from './footprint';
import {
  boundsOverlap,
  radiusBounds,
  WorldReachTieredBins,
  WorldSpatialBins,
  type WorldXzBounds,
} from './footprint';
import { gridWorldCoord, sampleVoxelColumnElevation } from './terrain';
import { clamp01 } from '@ashfox/internal-contracts';

type Raster = Omit<WorldLandUseMask, 'gridSize'>;

interface Crop extends Raster {
  readonly x0: number;
  readonly z0: number;
  readonly width: number;
}

export interface LandUseView {
  readonly cells: Uint8Array;
  readonly sample: (wx: number, wz: number) => WorldLandUse;
}

const view = (
  { size, cellSize, cells }: Raster,
  index: (x: number, z: number) => number,
): LandUseView => {
  const half = size * 0.5;
  const cell = (world: number) => Math.round((world + half) / cellSize);
  return {
    cells,
    sample: (wx, wz) => WORLD_LAND_USE_KINDS[cells[index(cell(wx), cell(wz))] ?? 0] ?? 'wild',
  };
};

export const fullLandUse = (mask: WorldLandUseMask): LandUseView => {
  const { gridSize } = mask;
  const clamp = (i: number) => Math.max(0, Math.min(gridSize - 1, i));
  return view(mask, (x, z) => clamp(z) * gridSize + clamp(x));
};

const croppedLandUse = (crop: Crop): LandUseView => {
  const { width, x0, z0 } = crop;
  return view(crop, (x, z) => {
    const col = x - x0;
    // Rows outside the crop and incomplete rows read missing cells. Never wrap columns.
    return col < 0 || col >= width ? -1 : (z - z0) * width + col;
  });
};
const LAND_USE_CODE = Object.fromEntries(
  WORLD_LAND_USE_KINDS.map((kind, code) => [kind, code]),
) as Readonly<Record<WorldLandUse, number>>;

// Mask codes are stable. Overlap precedence is independent of their numeric values.
const LAND_USE_PRIORITY: Readonly<Record<WorldLandUse, number>> = {
  wild: 0,
  village_yard: 1,
  village_road: 2,
  village_plaza: 3,
  water: 4,
  building_footprint: 5,
};

/**
 * Unit-scale canopy/footprint exclusion radius in metres for scatter assets: catalog trees reserve half
 * their `TreeSpeciesMeta` crown spread, every other prop `1.5m`.
 */
export const scatterPropRadius = (
  growth: Growth,
  asset: string,
  palette?: readonly string[],
): number => treeCrownRadiusM(growth, asset, palette) ?? 1.5;

export const isVillageOrBuildingLandUse = (lu: WorldLandUse): boolean =>
  lu === 'village_yard' ||
  lu === 'village_plaza' ||
  lu === 'village_road' ||
  lu === 'building_footprint';

/** Hard flora-exclusion zones: buildings, door approaches, paved roads, plazas, and water. */
export const isFloraHardExcludedLandUse = (lu: WorldLandUse): boolean =>
  lu === 'building_footprint' || lu === 'village_road' || lu === 'village_plaza' || lu === 'water';

interface LandUseBuildInputs {
  readonly gridSize: number;
  readonly size: number;
  readonly cellSize: number;
  readonly heights: Float32Array;
  readonly seaLevel: number;
  readonly riverMask: Float32Array;
  readonly waterLevel: Float32Array;
  readonly roadMask: Float32Array;
}

type LanePoint = WorldCompiledLane['points'][number];

export const laneSegmentDistance = (px: number, pz: number, a: LanePoint, b: LanePoint): number => {
  const vx = b[0] - a[0];
  const vz = b[2] - a[2];
  const len2 = vx * vx + vz * vz;
  const t = len2 > 0 ? clamp01(((px - a[0]) * vx + (pz - a[2]) * vz) / len2) : 0;
  return Math.hypot(px - (a[0] + vx * t), pz - (a[2] + vz * t));
};

/**
 * Exact XZ distance in metres to a lane or road centreline, including its endpoints.
 * An empty polyline has no centreline (Infinity); a singleton is a point.
 */
export const distToPolyline2d = (px: number, pz: number, pts: readonly LanePoint[]): number => {
  if (pts.length === 1) return laneSegmentDistance(px, pz, pts[0]!, pts[0]!);
  let best = Infinity;
  for (let i = 1; i < pts.length; i += 1) {
    best = Math.min(best, laneSegmentDistance(px, pz, pts[i - 1]!, pts[i]!));
  }
  return best;
};

type SettlementLandUse = Exclude<WorldLandUse, 'water' | 'wild'>;

type ContainsPoint = (x: number, z: number) => boolean;

type SettlementShape =
  | {
      readonly shape: 'circle';
      readonly kind: SettlementLandUse;
      readonly x: number;
      readonly z: number;
      readonly radius: number;
      readonly bounds: WorldXzBounds;
    }
  | {
      readonly shape: 'box';
      readonly kind: SettlementLandUse;
      readonly box: PlacementBox;
      readonly bounds: WorldXzBounds;
    }
  | {
      readonly shape: 'segment';
      readonly kind: SettlementLandUse;
      readonly a: LanePoint;
      readonly b: LanePoint;
      readonly radius: number;
      readonly bounds: WorldXzBounds;
    };

const circleShape = (
  kind: SettlementLandUse,
  [x, z]: readonly [number, number],
  radius: number,
): SettlementShape | null =>
  radius < 0 ? null : { shape: 'circle', kind, x, z, radius, bounds: radiusBounds(x, z, radius) };

const boxShape = (kind: SettlementLandUse, box: PlacementBox, margin: number): SettlementShape => {
  const expanded: PlacementBox = {
    ...box,
    footprint: [box.footprint[0] + 2 * margin, box.footprint[1] + 2 * margin],
  };
  return { shape: 'box', kind, box: expanded, bounds: placementBounds(expanded) };
};

export const maskBox = (mask: WorldVillageExclusionMask): PlacementBox => ({
  position: [mask.center[0], 0, mask.center[1]],
  facingDeg: mask.rotationDeg,
  footprint: [mask.halfSize[0] * 2, mask.halfSize[1] * 2],
});

const pushLaneShapes = (out: SettlementShape[], lane: WorldCompiledLane): void => {
  const radius = lane.width * 0.5 + 0.5;
  if (radius < 0) return;
  for (let i = 1; i < lane.points.length; i += 1) {
    const a = lane.points[i - 1]!;
    const b = lane.points[i]!;
    out.push({
      shape: 'segment',
      kind: 'village_road',
      a,
      b,
      radius,
      bounds: {
        minX: Math.min(a[0], b[0]) - radius,
        maxX: Math.max(a[0], b[0]) + radius,
        minZ: Math.min(a[2], b[2]) - radius,
        maxZ: Math.max(a[2], b[2]) + radius,
      },
    });
  }
};

const shapeIntersectsCircle = (
  s: SettlementShape,
  wx: number,
  wz: number,
  radius: number,
): boolean => {
  if (s.shape === 'circle') return Math.hypot(wx - s.x, wz - s.z) <= s.radius + radius;
  if (s.shape === 'box') {
    return radius === 0
      ? isPointInPlacement(s.box, wx, wz, 0)
      : distToPlacementBox(s.box, wx, wz) <= radius;
  }
  return laneSegmentDistance(wx, wz, s.a, s.b) <= s.radius + radius;
};

interface SettlementGeometry {
  readonly landUseShapes: readonly SettlementShape[];
  readonly footprintShapes: readonly SettlementShape[];
}

const pushIf = (out: SettlementShape[], shape: SettlementShape | null): void => {
  if (shape) out.push(shape);
};

const pushVillageShapes = (
  out: SettlementShape[],
  village: NonNullable<WorldCompiledSettlement['village']>,
  radius: number,
): void => {
  pushIf(out, circleShape('village_plaza', village.plazaCenter, village.plazaRadius + 1.4));
  pushIf(out, circleShape('village_yard', village.plazaCenter, radius));
  for (const tower of village.fortification?.towers ?? []) {
    pushIf(out, circleShape('building_footprint', tower.pos, tower.radius + 0.3));
  }
  for (const mask of village.exclusionMasks) {
    out.push(boxShape('village_yard', maskBox(mask), 0.5));
  }
  for (const lane of village.lanes) pushLaneShapes(out, lane);
};

/** Single geometry owner for both land-use classification and crown-clearance intersection. */
export const settlementRadius = (s: WorldCompiledSettlement) => Math.max(s.radius, s.safeZone);

const buildSettlementGeometry = (settlement: WorldCompiledSettlement): SettlementGeometry => {
  const { village, placements } = settlement;
  const landUseShapes: SettlementShape[] = [];
  const coreCircle = circleShape('village_yard', settlement.at, settlementRadius(settlement));
  const hasBuiltGeometry = Boolean(village) || placements.length > 0;
  if (hasBuiltGeometry) pushIf(landUseShapes, coreCircle);
  for (const p of placements) {
    landUseShapes.push(boxShape('building_footprint', p, 0.25));
    landUseShapes.push(boxShape('village_yard', p, 4.5));
    if (p.doorThreshold) pushIf(landUseShapes, circleShape('village_road', p.doorThreshold, 1.6));
  }
  if (village) pushVillageShapes(landUseShapes, village, settlement.radius);
  const footprintShapes = hasBuiltGeometry ? landUseShapes : coreCircle ? [coreCircle] : [];
  return {
    landUseShapes,
    footprintShapes,
  };
};

const SETTLEMENT_GEOMETRY = new WeakMap<WorldCompiledSettlement, SettlementGeometry>();

const settlementGeometry = (s: WorldCompiledSettlement): SettlementGeometry => {
  const cached = SETTLEMENT_GEOMETRY.get(s);
  if (cached) return cached;
  const built = buildSettlementGeometry(s);
  SETTLEMENT_GEOMETRY.set(s, built);
  return built;
};

const inExpandedBounds = (wx: number, wz: number, b: WorldXzBounds, pad: number): boolean =>
  wx >= b.minX - pad && wx <= b.maxX + pad && wz >= b.minZ - pad && wz <= b.maxZ + pad;

const FOOTPRINTS = new WeakMap<
  readonly WorldCompiledSettlement[],
  WorldReachTieredBins<SettlementShape>
>();

const footprintIndex = (settlements: readonly WorldCompiledSettlement[]) => {
  const cached = FOOTPRINTS.get(settlements);
  if (cached) return cached;
  const bins = new WorldReachTieredBins<SettlementShape>(GEOMETRY_BIN_SIZE_M);
  for (const site of settlements) {
    for (const shape of settlementGeometry(site).footprintShapes) {
      const { minX, maxX, minZ, maxZ } = shape.bounds;
      const reach = Math.max(maxX - minX, maxZ - minZ) * 0.5 + FEATURE_BOUNDS_PAD_M;
      bins.add((minX + maxX) * 0.5, (minZ + maxZ) * 0.5, reach, shape);
    }
  }
  FOOTPRINTS.set(settlements, bins);
  return bins;
};

/** A circular crown must clear the complete settlement land-use geometry, not just its stem site. */
export const hitsSettlementFootprint = (
  wx: number,
  wz: number,
  radius: number,
  settlements: readonly WorldCompiledSettlement[],
): boolean =>
  footprintIndex(settlements).someNear(
    wx,
    wz,
    radius,
    (shape) =>
      inExpandedBounds(wx, wz, shape.bounds, radius) &&
      shapeIntersectsCircle(shape, wx, wz, radius),
  );

export const forestCrownIntersectsSettlement = (
  growth: Growth,
  asset: string,
  wx: number,
  wz: number,
  settlements: readonly WorldCompiledSettlement[],
): boolean => {
  const id = resolveTreeAsset(growth, asset);
  if (id === null || growth.species[id]!.tier !== forestTier) return false;
  return hitsSettlementFootprint(wx, wz, treeCrownRadiusM(growth, id)!, settlements);
};

const expandBox = (
  b: { minX: number; maxX: number; minZ: number; maxZ: number },
  x: number,
  z: number,
  r: number,
): void => {
  b.minX = Math.min(b.minX, x - r);
  b.maxX = Math.max(b.maxX, x + r);
  b.minZ = Math.min(b.minZ, z - r);
  b.maxZ = Math.max(b.maxZ, z + r);
};

const computeSettlementAabb = (s: WorldCompiledSettlement): WorldXzBounds => {
  const rad = settlementRadius(s) + 2;
  const b = { minX: s.at[0] - rad, maxX: s.at[0] + rad, minZ: s.at[1] - rad, maxZ: s.at[1] + rad };
  for (const p of s.placements) {
    expandBox(
      b,
      p.position[0],
      p.position[2],
      Math.hypot(p.footprint[0], p.footprint[1]) * 0.5 + 6,
    );
  }
  if (!s.village) return b;
  expandBox(
    b,
    s.village.plazaCenter[0],
    s.village.plazaCenter[1],
    Math.max(s.radius, s.village.plazaRadius + 2),
  );
  for (const lane of s.village.lanes) {
    const pad = lane.width * 0.5 + 1;
    for (const pt of lane.points) expandBox(b, pt[0], pt[2], pad);
  }
  for (const t of s.village.fortification?.towers ?? []) {
    expandBox(b, t.pos[0], t.pos[1], t.radius + 1);
  }
  for (const m of s.village.exclusionMasks) {
    expandBox(b, m.center[0], m.center[1], Math.hypot(m.halfSize[0], m.halfSize[1]) + 1);
  }
  return b;
};

interface BoundedGeometry {
  readonly kind: SettlementLandUse;
  readonly bounds: WorldXzBounds;
  readonly contains: ContainsPoint;
}

const SETTLEMENT_BOUNDS = new WeakMap<WorldCompiledSettlement, WorldXzBounds>();

export const settlementAabb = (s: WorldCompiledSettlement): WorldXzBounds => {
  const cached = SETTLEMENT_BOUNDS.get(s);
  if (cached) return cached;
  const bounds = computeSettlementAabb(s);
  SETTLEMENT_BOUNDS.set(s, bounds);
  return bounds;
};

const inBounds = (wx: number, wz: number, b: WorldXzBounds): boolean =>
  wx >= b.minX && wx <= b.maxX && wz >= b.minZ && wz <= b.maxZ;

const intersectBounds = (a: WorldXzBounds, b: WorldXzBounds): WorldXzBounds | undefined => {
  const minX = Math.max(a.minX, b.minX);
  const maxX = Math.min(a.maxX, b.maxX);
  const minZ = Math.max(a.minZ, b.minZ);
  const maxZ = Math.min(a.maxZ, b.maxZ);
  if (minX <= maxX && minZ <= maxZ) return { minX, maxX, minZ, maxZ };
  return undefined;
};

const GEOMETRY_BIN_SIZE_M = 16;

// Keep inclusive narrow-phase edges despite rounding in transformed feature bounds.
const FEATURE_BOUNDS_PAD_M = 1e-9;

const indexGeometry = (
  settlements: readonly WorldCompiledSettlement[],
  region: WorldXzBounds,
): WorldSpatialBins<BoundedGeometry> => {
  const bins = new WorldSpatialBins<BoundedGeometry>(GEOMETRY_BIN_SIZE_M);
  for (const settlement of settlements) {
    // The existing settlement envelope also caps yard margins, towers and door approaches.
    const envelope = intersectBounds(settlementAabb(settlement), region);
    if (!envelope) continue;
    addSettlementGeometryToBins(bins, settlement, envelope);
  }
  return bins;
};

const addSettlementGeometryToBins = (
  bins: WorldSpatialBins<BoundedGeometry>,
  settlement: WorldCompiledSettlement,
  envelope: WorldXzBounds,
): void => {
  for (const shape of settlementGeometry(settlement).landUseShapes) {
    const bounds = intersectBounds(envelope, {
      minX: shape.bounds.minX - FEATURE_BOUNDS_PAD_M,
      maxX: shape.bounds.maxX + FEATURE_BOUNDS_PAD_M,
      minZ: shape.bounds.minZ - FEATURE_BOUNDS_PAD_M,
      maxZ: shape.bounds.maxZ + FEATURE_BOUNDS_PAD_M,
    });
    if (bounds) {
      bins.add(bounds, {
        kind: shape.kind,
        bounds,
        contains: (wx, wz) => shapeIntersectsCircle(shape, wx, wz, 0),
      });
    }
  }
};

const classifyCell = (
  wx: number,
  wz: number,
  idx: number,
  inp: LandUseBuildInputs,
  bins: WorldSpatialBins<BoundedGeometry>,
): number => {
  const wet =
    isWaterCell(inp.heights, inp.waterLevel, inp.seaLevel, idx) || inp.riverMask[idx]! >= 0.22;
  let landUse: WorldLandUse = wet ? 'water' : 'wild';
  const candidates = bins.at(wx, wz);
  if (!candidates) return LAND_USE_CODE[landUse];
  for (const {
    value: { kind, bounds, contains },
  } of candidates) {
    if (LAND_USE_PRIORITY[kind] <= LAND_USE_PRIORITY[landUse]) continue;
    if (!inBounds(wx, wz, bounds) || !contains(wx, wz)) continue;
    if (kind === 'building_footprint') return LAND_USE_CODE.building_footprint;
    landUse = kind;
  }
  if (landUse === 'village_yard' && inp.roadMask[idx]! >= 0.25) {
    return LAND_USE_CODE.village_road;
  }
  return LAND_USE_CODE[landUse];
};

export const gridBoundsRange = (
  inp: Pick<LandUseBuildInputs, 'gridSize' | 'size' | 'cellSize'>,
  bounds: WorldXzBounds | undefined,
): readonly [number, number, number, number] => {
  const maxIdx = inp.gridSize - 1;
  if (!bounds) return [0, maxIdx, 0, maxIdx];
  const half = inp.size * 0.5;
  const toGrid = (w: number, roundFn: (x: number) => number) =>
    Math.max(0, Math.min(maxIdx, roundFn((w + half) / inp.cellSize)));
  return [
    toGrid(bounds.minX, Math.floor),
    toGrid(bounds.maxX, Math.ceil),
    toGrid(bounds.minZ, Math.floor),
    toGrid(bounds.maxZ, Math.ceil),
  ];
};

const rasterizeLandUse = (
  inp: LandUseBuildInputs,
  bounds: WorldXzBounds | undefined,
  query: (region: WorldXzBounds) => readonly WorldCompiledSettlement[],
) => {
  const [gx0, gx1, gz0, gz1] = gridBoundsRange(inp, bounds);
  const { size, cellSize } = inp;
  if (bounds && !boundsOverlap(bounds, radiusBounds(0, 0, size / 2)))
    return { x0: 0, z0: 0, width: 0, size, cellSize, cells: new Uint8Array(0) };
  const width = gx1 - gx0 + 1;
  const cells = new Uint8Array(width * (gz1 - gz0 + 1));
  const worldAt = (cell: number) => gridWorldCoord(cell, inp.gridSize, inp.size);
  const [minX, maxX, minZ, maxZ] = [worldAt(gx0), worldAt(gx1), worldAt(gz0), worldAt(gz1)];
  const region = { minX, maxX, minZ, maxZ };
  const bins = indexGeometry(query(region), region);
  for (let gz = gz0; gz <= gz1; gz += 1) {
    const wz = worldAt(gz);
    const row = gz * inp.gridSize;
    for (let gx = gx0; gx <= gx1; gx += 1) {
      const idx = row + gx;
      const wx = worldAt(gx);
      cells[(gz - gz0) * width + gx - gx0] = classifyCell(wx, wz, idx, inp, bins);
    }
  }
  return { x0: gx0, z0: gz0, width, size, cellSize, cells };
};

export const buildLandUseWindow = (
  inp: LandUseBuildInputs,
  bounds: WorldXzBounds,
  query: (region: WorldXzBounds) => readonly WorldCompiledSettlement[],
): LandUseView => croppedLandUse(rasterizeLandUse(inp, bounds, query));

export const buildWorldLandUseMask = (
  inp: LandUseBuildInputs & { readonly settlements: readonly WorldCompiledSettlement[] },
): WorldLandUseMask => {
  const { cells } = rasterizeLandUse(inp, undefined, () => inp.settlements);
  return { gridSize: inp.gridSize, size: inp.size, cellSize: inp.cellSize, cells };
};
/** Water surface must exceed the ground by this much before a cell counts as submerged. */
const WATER_SURFACE_EPS = 0.05;

/** Road mask at or above this value (core and verge bands) is graded, walkable road. */
const ROAD_WALK_MASK = 0.35;

/** Minimum surface normal Y for off-road walkable ground. */
const NAV_MIN_NORMAL_Y = 0.72;

/** The single submerged-cell test: sea, lake, pond, and river water all come from `waterLevel`. */
export const isWaterCell = (
  heights: Float32Array,
  waterLevel: Float32Array,
  seaLevel: number,
  idx: number,
): boolean => heights[idx]! <= seaLevel || waterLevel[idx]! >= heights[idx]! + WATER_SURFACE_EPS;

/** Nearest heightfield cell index for a world-space XZ point. */
export const worldGridIndex = (
  hf: Pick<WorldHeightfield, 'size' | 'gridSize' | 'cellSize'>,
  wx: number,
  wz: number,
): number => {
  const half = hf.size * 0.5;
  const gx = Math.max(0, Math.min(hf.gridSize - 1, Math.round((wx + half) / hf.cellSize)));
  const gz = Math.max(0, Math.min(hf.gridSize - 1, Math.round((wz + half) / hf.cellSize)));
  return gz * hf.gridSize + gx;
};

/** World-space origin of a chunk along either axis. */
export const worldChunkOrigin = (
  hf: Pick<WorldHeightfield, 'size' | 'chunksPerAxis'>,
  chunk: number,
): number => gridWorldCoord(chunk, hf.chunksPerAxis + 1, hf.size);

/** Chunk owning a world-space coordinate, clamped to the terrain extent. */
export const worldChunkIndex = (
  hf: Pick<WorldHeightfield, 'size' | 'chunksPerAxis' | 'chunkSize'>,
  coordinate: number,
): number =>
  Math.max(
    0,
    Math.min(
      hf.chunksPerAxis - 1,
      Math.floor((coordinate - worldChunkOrigin(hf, 0)) / hf.chunkSize),
    ),
  );

/** Compiled world state every walkability query reads. */
export interface WorldWalkContext {
  readonly heightfield: WorldHeightfield;
  readonly settlements: readonly WorldCompiledSettlement[];
  readonly bridges: readonly WorldCompiledBridge[];
  readonly civilBlocks?: readonly WorldZ3VoxelBlock[];
}

const ROAD_SLOPE_TOP_CACHE = new WeakMap<
  readonly WorldZ3VoxelBlock[],
  ReadonlyMap<string, number>
>();

const roadSlopeBlockTop = (b: WorldZ3VoxelBlock): number | undefined => {
  if (b.kind !== 'road_slope' && !(b.kind === 'staircase' && b.half !== undefined)) {
    return undefined;
  }
  if (b.shape === 'slab') return b.y + (b.half === 'top' ? 1 : 0.5);
  return b.shape === 'stair' ? b.y + 0.75 : undefined;
};

const getRoadSlopeTopMap = (blocks: readonly WorldZ3VoxelBlock[]): ReadonlyMap<string, number> => {
  const cached = ROAD_SLOPE_TOP_CACHE.get(blocks);
  if (cached) return cached;
  const tops = new Map<string, number>();
  for (const b of blocks) {
    const top = roadSlopeBlockTop(b);
    if (top === undefined) continue;
    const key = `${b.x},${b.z}`;
    const prev = tops.get(key);
    if (prev === undefined || top > prev) tops.set(key, top);
  }
  ROAD_SLOPE_TOP_CACHE.set(blocks, tops);
  return tops;
};

const sampleRoadSlopeTopY = (
  blocks: readonly WorldZ3VoxelBlock[] | undefined,
  wx: number,
  wz: number,
): number | undefined => {
  if (!blocks || blocks.length === 0) return undefined;
  return getRoadSlopeTopMap(blocks).get(`${Math.floor(wx)},${Math.floor(wz)}`);
};

const BLOCKER_CELL_SIZE = 16;

const BLOCKER_CELL_BIAS = 32768;

const BLOCKER_CELL_STRIDE = 65536;

type SettlementPlacement = WorldCompiledSettlement['placements'][number];

type FortTower = NonNullable<
  NonNullable<WorldCompiledSettlement['village']>['fortification']
>['towers'][number];

type FortWall = NonNullable<
  NonNullable<WorldCompiledSettlement['village']>['fortification']
>['wallSegments'][number];

interface PlacementBlocker {
  readonly placement: SettlementPlacement;
  readonly settlement: WorldCompiledSettlement;
}

interface BlockerCell {
  readonly placements: PlacementBlocker[];
  readonly towers: FortTower[];
  readonly walls: FortWall[];
}

const BLOCKER_GRID_CACHE = new WeakMap<
  readonly WorldCompiledSettlement[],
  ReadonlyMap<number, BlockerCell>
>();

const blockerCellKey = (gx: number, gz: number): number =>
  (gx + BLOCKER_CELL_BIAS) * BLOCKER_CELL_STRIDE + (gz + BLOCKER_CELL_BIAS);

const ensureBlockerCell = (grid: Map<number, BlockerCell>, key: number): BlockerCell => {
  let cell = grid.get(key);
  if (!cell) {
    cell = { placements: [], towers: [], walls: [] };
    grid.set(key, cell);
  }
  return cell;
};

const addToBlockerRect = (
  grid: Map<number, BlockerCell>,
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
  push: (cell: BlockerCell) => void,
): void => {
  const x0 = Math.floor(minX / BLOCKER_CELL_SIZE);
  const x1 = Math.floor(maxX / BLOCKER_CELL_SIZE);
  const z0 = Math.floor(minZ / BLOCKER_CELL_SIZE);
  const z1 = Math.floor(maxZ / BLOCKER_CELL_SIZE);
  for (let gz = z0; gz <= z1; gz += 1) {
    for (let gx = x0; gx <= x1; gx += 1) push(ensureBlockerCell(grid, blockerCellKey(gx, gz)));
  }
};

const getBlockerGrid = (
  settlements: readonly WorldCompiledSettlement[],
): ReadonlyMap<number, BlockerCell> => {
  const cached = BLOCKER_GRID_CACHE.get(settlements);
  if (cached) return cached;
  const grid = new Map<number, BlockerCell>();
  for (const s of settlements) {
    for (const p of s.placements) {
      const b = placementBounds(p);
      const blocker = { placement: p, settlement: s };
      addToBlockerRect(grid, b.minX, b.maxX, b.minZ, b.maxZ, (c) => c.placements.push(blocker));
    }
    const fort = s.village?.fortification;
    if (!fort) continue;
    for (const t of fort.towers) {
      addToBlockerRect(
        grid,
        t.pos[0] - t.radius,
        t.pos[0] + t.radius,
        t.pos[1] - t.radius,
        t.pos[1] + t.radius,
        (c) => c.towers.push(t),
      );
    }
    for (const w of fort.wallSegments) {
      const pad = w.thickness * 0.5;
      addToBlockerRect(
        grid,
        Math.min(w.start[0], w.end[0]) - pad,
        Math.max(w.start[0], w.end[0]) + pad,
        Math.min(w.start[1], w.end[1]) - pad,
        Math.max(w.start[1], w.end[1]) + pad,
        (c) => c.walls.push(w),
      );
    }
  }
  BLOCKER_GRID_CACHE.set(settlements, grid);
  return grid;
};

const blockerCellAt = (grid: ReadonlyMap<number, BlockerCell>, wx: number, wz: number) =>
  grid.get(blockerCellKey(Math.floor(wx / BLOCKER_CELL_SIZE), Math.floor(wz / BLOCKER_CELL_SIZE)));

const hasPlacementBlocker = (
  cell: BlockerCell,
  wx: number,
  wz: number,
  insetM: number,
  settlement?: WorldCompiledSettlement,
): boolean => {
  for (const blocker of cell.placements) {
    if (
      (!settlement || blocker.settlement === settlement) &&
      isPointInPlacement(blocker.placement, wx, wz, -insetM)
    ) {
      return true;
    }
  }
  return false;
};

/** Reuses the nav blocker grid for inward-toleranced footprint tests, excluding fortifications. */
export const createPlacementBlockerQuery = (
  settlements: readonly WorldCompiledSettlement[],
  insetM: number,
): ((wx: number, wz: number, settlement?: WorldCompiledSettlement) => boolean) => {
  if (!(insetM >= 0)) throw new RangeError('Placement blocker inset must be nonnegative.');
  const grid = getBlockerGrid(settlements);
  return (wx, wz, settlement) => {
    const cell = blockerCellAt(grid, wx, wz);
    return cell !== undefined && hasPlacementBlocker(cell, wx, wz, insetM, settlement);
  };
};

const distToSeg2Sq = (
  wx: number,
  wz: number,
  a: readonly [number, number],
  b: readonly [number, number],
): number => {
  const vx = b[0] - a[0];
  const vz = b[1] - a[1];
  const len2 = vx * vx + vz * vz;
  const t =
    len2 > 1e-6 ? Math.max(0, Math.min(1, ((wx - a[0]) * vx + (wz - a[1]) * vz) / len2)) : 0;
  const dx = wx - (a[0] + vx * t);
  const dz = wz - (a[1] + vz * t);
  return dx * dx + dz * dz;
};

const isCellBlockedByBuilding = (
  wx: number,
  wz: number,
  settlements: readonly WorldCompiledSettlement[],
): boolean => {
  if (settlements.length === 0) return false;
  const cell = blockerCellAt(getBlockerGrid(settlements), wx, wz);
  if (!cell) return false;
  if (hasPlacementBlocker(cell, wx, wz, 0)) return true;
  for (let i = 0; i < cell.towers.length; i += 1) {
    const t = cell.towers[i]!;
    const dx = wx - t.pos[0];
    const dz = wz - t.pos[1];
    if (dx * dx + dz * dz <= t.radius * t.radius) return true;
  }
  for (let i = 0; i < cell.walls.length; i += 1) {
    const w = cell.walls[i]!;
    const half = w.thickness * 0.5;
    if (distToSeg2Sq(wx, wz, w.start, w.end) <= half * half) return true;
  }
  return false;
};

/** True when the XZ point is submerged and no bridge deck spans it. */
export const isPointInOpenWater = (ctx: WorldWalkContext, wx: number, wz: number): boolean => {
  const hf = ctx.heightfield;
  const idx = worldGridIndex(hf, wx, wz);
  return (
    isWaterCell(hf.heights, hf.waterLevel, hf.seaLevel, idx) &&
    !findBridgeDeckAt(ctx.bridges, wx, wz)
  );
};

/** Ground walkability ignoring buildings: deck, then water, then road/portal, then slope. */
export const isTerrainWalkable = (ctx: WorldWalkContext, wx: number, wz: number): boolean => {
  if (findBridgeDeckAt(ctx.bridges, wx, wz)) return true;
  const hf = ctx.heightfield;
  const idx = worldGridIndex(hf, wx, wz);
  if (isWaterCell(hf.heights, hf.waterLevel, hf.seaLevel, idx)) return false;
  if (hf.roadMask[idx]! >= ROAD_WALK_MASK || (hf.cavePortalMask[idx]! & 1) !== 0) return true;
  return hf.normals[idx * 3 + 1]! >= NAV_MIN_NORMAL_Y;
};

/**
 * Exterior terrain walkability for `nav.bin`. The footprint excludes ground routes
 * under buildings. Interior movement uses the placement-transformed structure collision geometry.
 */
export const isPointWalkable = (ctx: WorldWalkContext, wx: number, wz: number): boolean =>
  !isCellBlockedByBuilding(wx, wz, ctx.settlements) && isTerrainWalkable(ctx, wx, wz);

/** Straight-line link test: both endpoints stand on walkable ground, the interior is fully walkable. */
export const isWalkableLink = (
  ctx: WorldWalkContext,
  ax: number,
  az: number,
  bx: number,
  bz: number,
  stepFactor = 1,
): boolean => {
  if (!isTerrainWalkable(ctx, ax, az) || !isTerrainWalkable(ctx, bx, bz)) return false;
  const span = Math.hypot(bx - ax, bz - az);
  if (span <= 1e-3) return true;
  const steps = Math.max(2, Math.ceil(span / Math.max(0.5, ctx.heightfield.cellSize * stepFactor)));
  for (let i = 1; i < steps; i += 1) {
    const t = i / steps;
    if (!isPointWalkable(ctx, ax + (bx - ax) * t, az + (bz - az) * t)) return false;
  }
  return true;
};

/** The single nav surface height: bridge deck, else voxel column top elevated by road slope slabs/stairs. */
export const navSurfaceY = (ctx: WorldWalkContext, wx: number, wz: number): number => {
  const deck = findBridgeDeckAt(ctx.bridges, wx, wz);
  if (deck) return bridgeDeckHeightAt(deck, wx, wz);
  const hf = ctx.heightfield;
  const baseY = sampleVoxelColumnElevation(hf.heights, hf.gridSize, hf.size, hf.chunkSize, wx, wz);
  const slopeY = sampleRoadSlopeTopY(ctx.civilBlocks, wx, wz);
  return slopeY !== undefined && slopeY > baseY && slopeY <= baseY + 1 ? slopeY : baseY;
};

const isWalkableCandidate = (
  ctx: WorldWalkContext,
  px: number,
  pz: number,
  half: number,
  dist: number,
  radius: number,
  bestDist: number,
): boolean =>
  dist <= radius &&
  dist < bestDist &&
  Math.abs(px) <= half &&
  Math.abs(pz) <= half &&
  isPointWalkable(ctx, px, pz);

/**
 * Nearest fully walkable cell centre within `radius` metres of `(wx, wz)`, grounded on the nav
 * surface, or `null` when none exists.
 */
export const snapToWalkable = (
  ctx: WorldWalkContext,
  wx: number,
  wz: number,
  radius: number,
): readonly [number, number, number] | null => {
  if (isPointWalkable(ctx, wx, wz)) return [wx, navSurfaceY(ctx, wx, wz), wz];
  const { cellSize, size } = ctx.heightfield;
  const rad = Math.ceil(radius / cellSize);
  let best: readonly [number, number] | null = null;
  let bestDist = Infinity;
  for (let dz = -rad; dz <= rad; dz += 1) {
    for (let dx = -rad; dx <= rad; dx += 1) {
      const [px, pz] = [wx + dx * cellSize, wz + dz * cellSize];
      const dist = Math.hypot(dx, dz) * cellSize;
      if (!isWalkableCandidate(ctx, px, pz, size * 0.5, dist, radius, bestDist)) continue;
      best = [px, pz];
      bestDist = dist;
    }
  }
  return best ? [best[0], navSurfaceY(ctx, best[0], best[1]), best[1]] : null;
};

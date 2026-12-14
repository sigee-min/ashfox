import { clamp01 } from '@ashfox/internal-contracts';
import type {
  WorldCompiledLane,
  WorldCompiledSettlement,
  WorldLandUse,
  WorldLandUseMask,
  WorldVillageExclusionMask,
} from './contract';
import { WORLD_LAND_USE_KINDS } from './contractWorldEnv';
import {
  distToPlacementBox,
  isPointInPlacement,
  placementBounds,
  type PlacementBox,
} from './footprint';
import { gridWorldCoord } from './noise';

import {
  radiusBounds,
  boundsOverlap,
  WorldReachTieredBins,
  WorldSpatialBins,
  type WorldXzBounds,
} from './spatialBins';
import { resolveTreeAsset, TREE_SPECIES_META, treeCrownRadiusM } from './treeCatalog';
import { isWaterCell } from './walkability';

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
export const scatterPropRadius = (asset: string): number => treeCrownRadiusM(asset) ?? 1.5;

export const isVillageOrBuildingLandUse = (lu: WorldLandUse): boolean =>
  lu === 'village_yard' ||
  lu === 'village_plaza' ||
  lu === 'village_road' ||
  lu === 'building_footprint';

/** Hard flora-exclusion zones: buildings, door approaches, paved roads, plazas, and water. */
export const isFloraHardExcludedLandUse = (lu: WorldLandUse): boolean =>
  lu === 'building_footprint' || lu === 'village_road' || lu === 'village_plaza' || lu === 'water';

export interface LandUseWindow extends Omit<WorldLandUseMask, 'gridSize'> {
  readonly x0: number;
  readonly z0: number;
  readonly width: number;
}

export const landUseAt = (
  mask: WorldLandUseMask | LandUseWindow,
  wx: number,
  wz: number,
): WorldLandUse => {
  const half = mask.size * 0.5;
  const x = Math.round((wx + half) / mask.cellSize);
  const z = Math.round((wz + half) / mask.cellSize);
  if ('width' in mask) {
    const col = x - mask.x0;
    if (col < 0 || col >= mask.width) return 'wild';
    return WORLD_LAND_USE_KINDS[mask.cells[(z - mask.z0) * mask.width + col] ?? 0] ?? 'wild';
  }
  const gx = Math.max(0, Math.min(mask.gridSize - 1, x));
  const gz = Math.max(0, Math.min(mask.gridSize - 1, z));
  return WORLD_LAND_USE_KINDS[mask.cells[gz * mask.gridSize + gx] ?? 0] ?? 'wild';
};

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
const buildSettlementGeometry = (settlement: WorldCompiledSettlement): SettlementGeometry => {
  const { village, placements } = settlement;
  const landUseShapes: SettlementShape[] = [];
  const coreCircle = circleShape(
    'village_yard',
    settlement.at,
    Math.max(settlement.radius, settlement.safeZone),
  );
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
  asset: string,
  wx: number,
  wz: number,
  settlements: readonly WorldCompiledSettlement[],
): boolean => {
  const id = resolveTreeAsset(asset);
  if (id === null || TREE_SPECIES_META[id].tier !== 'forest') return false;
  return hitsSettlementFootprint(wx, wz, treeCrownRadiusM(id)!, settlements);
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
  const rad = Math.max(s.radius, s.safeZone) + 2;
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

export const buildLandUseWindow = (
  inp: LandUseBuildInputs,
  bounds: WorldXzBounds | undefined,
  query: (region: WorldXzBounds) => readonly WorldCompiledSettlement[],
): LandUseWindow => {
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

export const buildWorldLandUseMask = (
  inp: LandUseBuildInputs & { readonly settlements: readonly WorldCompiledSettlement[] },
): WorldLandUseMask => {
  const { cells } = buildLandUseWindow(inp, undefined, () => inp.settlements);
  return { gridSize: inp.gridSize, size: inp.size, cellSize: inp.cellSize, cells };
};

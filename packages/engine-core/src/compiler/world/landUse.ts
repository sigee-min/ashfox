import { clamp01 } from '@ashfox/internal-contracts';
import type {
  WorldCompiledLane,
  WorldCompiledPlacement,
  WorldCompiledSettlement,
  WorldLandUse,
  WorldLandUseMask,
  WorldProduct,
  WorldVillageExclusionMask,
} from './contract';
import { isPointInPlacement, placementLocalOffset } from './footprint';
import { gridWorldCoord } from './noise';
import { isWaterCell } from './walkability';

const WORLD_LAND_USE_KINDS = [
  'wild',
  'village_yard',
  'village_plaza',
  'village_road',
  'building_footprint',
  'water',
] as const;

const LAND_USE_CODE: Readonly<Record<WorldLandUse, number>> = {
  wild: 0,
  village_yard: 1,
  village_plaza: 2,
  village_road: 3,
  building_footprint: 4,
  water: 5,
};

const TREE_ASSET_RE =
  /tree|oak|maple|elm|willow|grove|pine|spruce|fir|conifer|cedar|birch|aspen|palm|dead|snag|withered|charred|burnt/i;

/** Canopy/footprint exclusion radius in metres for scatter assets (`tree >= 3.5m`, `shrub >= 1.5m`). */
export const scatterPropRadius = (asset: string): number => (TREE_ASSET_RE.test(asset) ? 3.5 : 1.5);

export const isVillageOrBuildingLandUse = (lu: WorldLandUse): boolean =>
  lu === 'village_yard' ||
  lu === 'village_plaza' ||
  lu === 'village_road' ||
  lu === 'building_footprint';

/** Hard flora-exclusion zones: buildings, door approaches, paved roads, plazas, and water. */
export const isFloraHardExcludedLandUse = (lu: WorldLandUse): boolean =>
  lu === 'building_footprint' || lu === 'village_road' || lu === 'village_plaza' || lu === 'water';

export const landUseAt = (mask: WorldLandUseMask, wx: number, wz: number): WorldLandUse => {
  const half = mask.size * 0.5;
  const gx = Math.max(0, Math.min(mask.gridSize - 1, Math.round((wx + half) / mask.cellSize)));
  const gz = Math.max(0, Math.min(mask.gridSize - 1, Math.round((wz + half) / mask.cellSize)));
  const code = mask.cells[gz * mask.gridSize + gx] ?? 0;
  return WORLD_LAND_USE_KINDS[code] ?? 'wild';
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
  readonly settlements: readonly WorldCompiledSettlement[];
}

const distToPolyline2d = (
  px: number,
  pz: number,
  pts: readonly (readonly [number, number, number])[],
): number => {
  let best = Infinity;
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    const vx = b[0] - a[0];
    const vz = b[2] - a[2];
    const len2 = vx * vx + vz * vz;
    const t = len2 > 1e-6 ? clamp01(((px - a[0]) * vx + (pz - a[2]) * vz) / len2) : 0;
    best = Math.min(best, Math.hypot(px - (a[0] + vx * t), pz - (a[2] + vz * t)));
  }
  return best;
};

const isInExclusionMask = (
  wx: number,
  wz: number,
  m: WorldVillageExclusionMask,
  margin = 0,
): boolean => {
  const [lx, lz] = placementLocalOffset(
    {
      position: [m.center[0], 0, m.center[1]],
      facingDeg: m.rotationDeg,
      footprint: [m.halfSize[0] * 2, m.halfSize[1] * 2],
    },
    wx,
    wz,
  );
  return Math.abs(lx) <= m.halfSize[0] + margin && Math.abs(lz) <= m.halfSize[1] + margin;
};

const isBuildingFootprint = (
  wx: number,
  wz: number,
  placements: readonly WorldCompiledPlacement[],
): boolean => placements.some((p) => isPointInPlacement(p, wx, wz, 0.25));

const isPlazaCell = (
  wx: number,
  wz: number,
  settlements: readonly WorldCompiledSettlement[],
): boolean =>
  settlements.some(
    (s) =>
      s.village !== undefined &&
      Math.hypot(wx - s.village.plazaCenter[0], wz - s.village.plazaCenter[1]) <=
        s.village.plazaRadius + 1.4,
  );

const isInsideSettlementYard = (wx: number, wz: number, s: WorldCompiledSettlement): boolean => {
  if (!s.village && s.placements.length === 0) return false;
  const yardRad = Math.max(s.radius, s.safeZone);
  if (Math.hypot(wx - s.at[0], wz - s.at[1]) <= yardRad) return true;
  if (
    s.village &&
    Math.hypot(wx - s.village.plazaCenter[0], wz - s.village.plazaCenter[1]) <= s.radius
  ) {
    return true;
  }
  if (s.placements.some((p) => isPointInPlacement(p, wx, wz, 4.5))) return true;
  return Boolean(s.village?.exclusionMasks.some((m) => isInExclusionMask(wx, wz, m, 0.5)));
};

const isOnVillageLane = (wx: number, wz: number, lanes: readonly WorldCompiledLane[]): boolean =>
  lanes.some((l) => distToPolyline2d(wx, wz, l.points) <= l.width * 0.5 + 0.5);

const isDoorApproach = (
  wx: number,
  wz: number,
  placements: readonly WorldCompiledPlacement[],
): boolean =>
  placements.some(
    (p) =>
      p.doorThreshold !== undefined &&
      Math.hypot(wx - p.doorThreshold[0], wz - p.doorThreshold[1]) <= 1.6,
  );

const isVillageRoadCell = (
  wx: number,
  wz: number,
  roadMaskVal: number,
  settlements: readonly WorldCompiledSettlement[],
): boolean => {
  for (const s of settlements) {
    if (isDoorApproach(wx, wz, s.placements)) return true;
    if (s.village && isOnVillageLane(wx, wz, s.village.lanes)) return true;
    if (roadMaskVal >= 0.25 && isInsideSettlementYard(wx, wz, s)) return true;
  }
  return false;
};

const classifyCell = (
  wx: number,
  wz: number,
  idx: number,
  inp: LandUseBuildInputs,
  allPlacements: readonly WorldCompiledPlacement[],
): number => {
  if (isBuildingFootprint(wx, wz, allPlacements)) return LAND_USE_CODE.building_footprint;
  if (isWaterCell(inp.heights, inp.waterLevel, inp.seaLevel, idx) || inp.riverMask[idx]! >= 0.22) {
    return LAND_USE_CODE.water;
  }
  if (isPlazaCell(wx, wz, inp.settlements)) return LAND_USE_CODE.village_plaza;
  if (isVillageRoadCell(wx, wz, inp.roadMask[idx]!, inp.settlements)) {
    return LAND_USE_CODE.village_road;
  }
  if (inp.settlements.some((s) => isInsideSettlementYard(wx, wz, s))) {
    return LAND_USE_CODE.village_yard;
  }
  return LAND_USE_CODE.wild;
};

/** Builds the single-authority per-cell `WorldLandUseMask` for scatter, flora, and village passes. */
export const buildWorldLandUseMask = (inp: LandUseBuildInputs): WorldLandUseMask => {
  const cells = new Uint8Array(inp.gridSize * inp.gridSize);
  const allPlacements = inp.settlements.flatMap((s) => s.placements);
  for (let gz = 0; gz < inp.gridSize; gz += 1) {
    const wz = gridWorldCoord(gz, inp.gridSize, inp.size);
    const row = gz * inp.gridSize;
    for (let gx = 0; gx < inp.gridSize; gx += 1) {
      const idx = row + gx;
      const wx = gridWorldCoord(gx, inp.gridSize, inp.size);
      cells[idx] = classifyCell(wx, wz, idx, inp, allPlacements);
    }
  }
  return { gridSize: inp.gridSize, size: inp.size, cellSize: inp.cellSize, cells };
};

const fallbackLandUseCache = new WeakMap<WorldProduct, WorldLandUseMask>();

/** Returns `product.landUse` or lazily computes the canonical mask when a worker/mock omitted it. */
export const resolveWorldLandUse = (product: WorldProduct): WorldLandUseMask => {
  const existing = product.landUse;
  if (existing && existing.cells instanceof Uint8Array) return existing;
  const hit = fallbackLandUseCache.get(product);
  if (hit) return hit;
  const hf = product.heightfield;
  const built = buildWorldLandUseMask({
    gridSize: hf.gridSize,
    size: hf.size,
    cellSize: hf.cellSize,
    heights: hf.heights,
    seaLevel: hf.seaLevel,
    riverMask: hf.riverMask,
    waterLevel: hf.waterLevel,
    roadMask: hf.roadMask,
    settlements: product.settlements,
  });
  fallbackLandUseCache.set(product, built);
  return built;
};

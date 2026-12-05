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

interface LandUseBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}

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
  readonly bounds?: LandUseBounds;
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

const isBuildingFootprint = (wx: number, wz: number, s: WorldCompiledSettlement): boolean => {
  if (s.placements.some((p) => isPointInPlacement(p, wx, wz, 0.25))) return true;
  if (
    s.village?.synthBuildings?.some((b) =>
      isPointInPlacement(
        { position: b.position, facingDeg: b.facingDeg, footprint: b.footprint },
        wx,
        wz,
        0.25,
      ),
    )
  ) {
    return true;
  }
  if (
    s.village?.fortification?.towers.some(
      (t) => Math.hypot(wx - t.pos[0], wz - t.pos[1]) <= t.radius + 0.3,
    )
  ) {
    return true;
  }
  return false;
};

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

const settlementAabb = (s: WorldCompiledSettlement): LandUseBounds => {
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
  for (const m of s.village.exclusionMasks) {
    expandBox(b, m.center[0], m.center[1], Math.hypot(m.halfSize[0], m.halfSize[1]) + 1);
  }
  return b;
};

interface BoundedSettlement {
  readonly settlement: WorldCompiledSettlement;
  readonly bounds: LandUseBounds;
}

const inBounds = (wx: number, wz: number, b: LandUseBounds): boolean =>
  wx >= b.minX && wx <= b.maxX && wz >= b.minZ && wz <= b.maxZ;

const hasBoundedFootprint = (
  wx: number,
  wz: number,
  bounded: readonly BoundedSettlement[],
): boolean =>
  bounded.some(
    ({ settlement, bounds }) => inBounds(wx, wz, bounds) && isBuildingFootprint(wx, wz, settlement),
  );

const classifyCell = (
  wx: number,
  wz: number,
  idx: number,
  inp: LandUseBuildInputs,
  bounded: readonly BoundedSettlement[],
): number => {
  if (isWaterCell(inp.heights, inp.waterLevel, inp.seaLevel, idx) || inp.riverMask[idx]! >= 0.22) {
    return hasBoundedFootprint(wx, wz, bounded)
      ? LAND_USE_CODE.building_footprint
      : LAND_USE_CODE.water;
  }
  const near = bounded.filter((b) => inBounds(wx, wz, b.bounds)).map((b) => b.settlement);
  if (near.length === 0) return LAND_USE_CODE.wild;
  if (near.some((s) => isBuildingFootprint(wx, wz, s))) {
    return LAND_USE_CODE.building_footprint;
  }
  if (isPlazaCell(wx, wz, near)) return LAND_USE_CODE.village_plaza;
  if (isVillageRoadCell(wx, wz, inp.roadMask[idx]!, near)) return LAND_USE_CODE.village_road;
  return near.some((s) => isInsideSettlementYard(wx, wz, s))
    ? LAND_USE_CODE.village_yard
    : LAND_USE_CODE.wild;
};

const gridBoundsRange = (inp: LandUseBuildInputs): readonly [number, number, number, number] => {
  const maxIdx = inp.gridSize - 1;
  if (!inp.bounds) return [0, maxIdx, 0, maxIdx];
  const half = inp.size * 0.5;
  const toGrid = (w: number, roundFn: (x: number) => number) =>
    Math.max(0, Math.min(maxIdx, roundFn((w + half) / inp.cellSize)));
  return [
    toGrid(inp.bounds.minX, Math.floor),
    toGrid(inp.bounds.maxX, Math.ceil),
    toGrid(inp.bounds.minZ, Math.floor),
    toGrid(inp.bounds.maxZ, Math.ceil),
  ];
};

/** Builds the single-authority per-cell `WorldLandUseMask` for scatter, flora, and village passes. */
export const buildWorldLandUseMask = (inp: LandUseBuildInputs): WorldLandUseMask => {
  const cells = new Uint8Array(inp.gridSize * inp.gridSize);
  const bounded: BoundedSettlement[] = inp.settlements.map((settlement) => ({
    settlement,
    bounds: settlementAabb(settlement),
  }));
  const [gx0, gx1, gz0, gz1] = gridBoundsRange(inp);
  for (let gz = gz0; gz <= gz1; gz += 1) {
    const wz = gridWorldCoord(gz, inp.gridSize, inp.size);
    const row = gz * inp.gridSize;
    for (let gx = gx0; gx <= gx1; gx += 1) {
      const idx = row + gx;
      const wx = gridWorldCoord(gx, inp.gridSize, inp.size);
      cells[idx] = classifyCell(wx, wz, idx, inp, bounded);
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

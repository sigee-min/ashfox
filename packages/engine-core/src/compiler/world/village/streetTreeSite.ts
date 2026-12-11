import { createLazyValue } from '../../../lazy';
import type { WorldCompiledRoad, WorldCompiledSettlement, WorldScatterInstance } from '../contract';
import {
  distSegmentToPlacementBox,
  placementBounds,
  placementsOverlap,
  type PlacementBox,
} from '../footprint';
import { hitsSettlementFootprint } from '../landUse';
import { sampleVoxelColumnElevation } from '../noise';
import { WorldReachTieredBins, WorldSpatialBins } from '../spatialBins';
import { TREE_SCALE_TIERS, TREE_SPECIES_META, resolveTreeAsset } from '../treeCatalog';
import { distToSegment2d, gridCellIndex, type VillageTerrainEnv, type Xz } from './contract';
import { isWorldPropAsset, propSpecOf } from './propCatalog';
import { URBAN_ROAD_SURFACE_CODES, surfaceIndexOf } from './regime';

const STREET_TREE_BIN_SPAN_M = 16;
const PATH_GAP_M = 0.1;
const STREET_PROP_GAP_M = 0.1;
const STREET_CROWN_PAD_REACH = TREE_SCALE_TIERS.street.maxSpreadM * 0.5 + STREET_PROP_GAP_M;
const ASPHALT_SURFACE = surfaceIndexOf('asphalt');
const URBAN_TRAVEL_SURFACES: ReadonlySet<number> = new Set([
  URBAN_ROAD_SURFACE_CODES.asphaltLaneDashed,
  URBAN_ROAD_SURFACE_CODES.asphaltLaneDashedX,
  URBAN_ROAD_SURFACE_CODES.asphaltCrosswalk,
  URBAN_ROAD_SURFACE_CODES.asphaltCrosswalkX,
  URBAN_ROAD_SURFACE_CODES.manholeCover,
]);

/** Snaps any world XZ to the stamped voxel column centre used by trees and grate pits. */
export const streetBlockCentre = ([x, z]: Xz): Xz => [Math.floor(x) + 0.5, Math.floor(z) + 0.5];

/** True when `asset` resolves to a street-tier catalog tree species. */
export const isStreetTreeAsset = (asset: string): boolean => {
  const id = resolveTreeAsset(asset);
  return id !== null && TREE_SPECIES_META[id].tier === 'street';
};

/** Street-tier tree crown envelope (`4m x 4m`) centred on its snapped voxel column. */
const streetCrownBox = (at: Xz): PlacementBox => ({
  position: [at[0], 0, at[1]],
  facingDeg: 0,
  footprint: [TREE_SCALE_TIERS.street.maxSpreadM, TREE_SCALE_TIERS.street.maxSpreadM],
});

/** Street-tier tree grate pit envelope (`1.4m x 1.4m`) centred on its snapped voxel column. */
export const streetPitBox = (at: Xz): PlacementBox => ({
  position: [at[0], 0, at[1]],
  facingDeg: 0,
  footprint: [TREE_SCALE_TIERS.street.pitWidthM, TREE_SCALE_TIERS.street.pitWidthM],
});

const growBox = (box: PlacementBox, gap: number): PlacementBox => ({
  ...box,
  footprint: [box.footprint[0] + gap * 2, box.footprint[1] + gap * 2],
});

/** True when a heightfield cell belongs to an urban motor carriageway. */
export const isUrbanRoadwayCell = (
  env: Pick<VillageTerrainEnv, 'roadSurface' | 'roadMask'>,
  idx: number,
): boolean => {
  const surface = env.roadSurface[idx]!;
  return (
    URBAN_TRAVEL_SURFACES.has(surface) ||
    (surface === ASPHALT_SURFACE && env.roadMask[idx]! >= 0.88)
  );
};

/** Marks a street tree's grate pit cell when it stands clear of urban motor carriageways. */
export const markStreetTreeGrateCell = (
  env: Pick<VillageTerrainEnv, 'gridSize' | 'size' | 'cellSize' | 'roadSurface' | 'roadMask'>,
  at: Xz,
  ensureMask = false,
): void => {
  const idx = gridCellIndex(env, ...at);
  if (isUrbanRoadwayCell(env, idx)) return;
  if (ensureMask) env.roadMask[idx] = Math.max(env.roadMask[idx]!, 0.82);
  env.roadSurface[idx] = URBAN_ROAD_SURFACE_CODES.treeGrate;
};

export interface StreetTreeTerrainView {
  readonly gridSize: number;
  readonly size: number;
  readonly chunkSize: number;
  readonly cellSize: number;
  readonly seaLevel: number;
  readonly heights: Float32Array;
  readonly riverMask: Float32Array;
  readonly waterLevel: Float32Array;
  readonly roadMask: Float32Array;
  readonly roadSurface: Uint8Array;
}

/** Any resolved tree or world prop placement (village prop, authored POI, or scatter). */
export interface StreetTreeObstacle {
  readonly asset: string;
  readonly position: readonly [number, number, number];
  readonly facingDeg?: number;
  readonly scale?: number;
  readonly stretchX?: number;
  readonly kind?: string;
}

interface StreetTreeCheckEnv {
  readonly settlements: readonly WorldCompiledSettlement[];
  readonly roads: readonly WorldCompiledRoad[];
  readonly extraObstacles?: readonly StreetTreeObstacle[];
  readonly terrain?: StreetTreeTerrainView;
  readonly groundY?: number;
}

const isStreetTerrainCellBlocked = (terrain: StreetTreeTerrainView, idx: number): string | null => {
  const ground = Math.round(terrain.heights[idx]!);
  if (
    ground <= terrain.seaLevel ||
    terrain.riverMask[idx]! >= 0.12 ||
    terrain.waterLevel[idx]! >= ground - 0.1
  ) {
    return 'water';
  }
  const surface = terrain.roadSurface[idx]!;
  if (
    isUrbanRoadwayCell(terrain, idx) ||
    surface === URBAN_ROAD_SURFACE_CODES.laneSolid ||
    surface === URBAN_ROAD_SURFACE_CODES.stopBar
  ) {
    return 'urban roadway';
  }
  return null;
};

const checkStreetPitTerrain = (
  at: Xz,
  pit: PlacementBox,
  terrain: StreetTreeTerrainView,
): string | null => {
  const b = placementBounds(pit);
  const half = terrain.size * 0.5;
  const limit = half - 2;
  if (b.minX < -limit || b.maxX >= limit || b.minZ < -limit || b.maxZ >= limit) {
    return 'pit out of bounds';
  }
  const centreHit = isStreetTerrainCellBlocked(terrain, gridCellIndex(terrain, ...at));
  if (centreHit) return centreHit;
  const cs = terrain.cellSize;
  const minGx = Math.max(0, Math.floor((b.minX + half) / cs));
  const maxGx = Math.min(terrain.gridSize - 1, Math.ceil((b.maxX + half) / cs));
  const minGz = Math.max(0, Math.floor((b.minZ + half) / cs));
  const maxGz = Math.min(terrain.gridSize - 1, Math.ceil((b.maxZ + half) / cs));
  for (let gz = minGz; gz <= maxGz; gz += 1) {
    const cz = gz * cs - half;
    for (let gx = minGx; gx <= maxGx; gx += 1) {
      const cx = gx * cs - half;
      if (!placementsOverlap(pit, { position: [cx, 0, cz], facingDeg: 0, footprint: [cs, cs] })) {
        continue;
      }
      const hit = isStreetTerrainCellBlocked(terrain, gz * terrain.gridSize + gx);
      if (hit) return hit;
    }
  }
  return null;
};

const polylineHitsBox = (
  box: PlacementBox,
  points: readonly (readonly [number, number, number])[],
  margin: number,
): boolean => {
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1]!;
    const b = points[i]!;
    if (distSegmentToPlacementBox(box, [a[0], a[2]], [b[0], b[2]]) < margin) return true;
  }
  return false;
};

/** Checks that an authored street-tree planting elevation matches its final ground column. */
export const checkStreetPlantingElevation = (
  rawAt: Xz,
  groundY: number,
  terrain: Pick<StreetTreeTerrainView, 'heights' | 'gridSize' | 'size' | 'chunkSize'>,
): 'planting elevation' | null => {
  const at = streetBlockCentre(rawAt);
  const expectedY = sampleVoxelColumnElevation(
    terrain.heights,
    terrain.gridSize,
    terrain.size,
    terrain.chunkSize,
    at[0],
    at[1],
  );
  return Math.round(groundY) === expectedY ? null : 'planting elevation';
};

const streetCrownsOverlap = (crown: PlacementBox, otherAt: Xz): boolean =>
  placementsOverlap(crown, streetCrownBox(otherAt));

const neighbouringTreeCrownReach = (id: NonNullable<ReturnType<typeof resolveTreeAsset>>) =>
  (TREE_SCALE_TIERS.street.maxSpreadM + TREE_SPECIES_META[id].maxSpreadM) * 0.5;

const neighbouringTreeCrownOverlaps = (
  at: Xz,
  crown: PlacementBox,
  obs: Pick<StreetTreeObstacle, 'asset' | 'position'>,
): boolean => {
  const otherAt = streetBlockCentre([obs.position[0], obs.position[2]]);
  const otherId = resolveTreeAsset(obs.asset);
  if (otherId === null || TREE_SPECIES_META[otherId].tier === 'street') {
    return streetCrownsOverlap(crown, otherAt);
  }
  return Math.hypot(at[0] - otherAt[0], at[1] - otherAt[1]) < neighbouringTreeCrownReach(otherId);
};

const unorientedPropWidth = (half: readonly [number, number], scale: number): number =>
  Math.max(half[0], half[1]) * 2 * scale;

const obstacleStreetViolation = (
  at: Xz,
  crown: PlacementBox,
  paddedCrown: PlacementBox,
  paddedPit: PlacementBox,
  obs: StreetTreeObstacle,
): 'neighbouring tree crown' | 'lamp head' | 'ground prop' | null => {
  if (obs.kind === 'tree' || resolveTreeAsset(obs.asset) !== null) {
    return neighbouringTreeCrownOverlaps(at, crown, obs) ? 'neighbouring tree crown' : null;
  }
  if (!isWorldPropAsset(obs.asset)) return null;
  const spec = propSpecOf(obs.asset);
  const scale = obs.scale ?? 1;
  const width = unorientedPropWidth(spec.half, scale);
  const box: PlacementBox =
    obs.facingDeg === undefined
      ? {
          position: obs.position,
          facingDeg: 0,
          footprint: [width, width],
        }
      : {
          position: obs.position,
          facingDeg: obs.facingDeg,
          footprint: [spec.half[0] * 2 * scale * (obs.stretchX ?? 1), spec.half[1] * 2 * scale],
        };
  if (obs.asset === 'modern_streetlight' && placementsOverlap(paddedCrown, box)) {
    return 'lamp head';
  }
  if (!spec.hangs && !spec.underfoot && placementsOverlap(paddedPit, box)) return 'ground prop';
  return null;
};

/** Clearance violation between a street tree at `rawAt` and another tree or prop, or `null`. */
export const streetTreeObstacleViolation = (
  rawAt: Xz,
  obs: StreetTreeObstacle,
): 'neighbouring tree crown' | 'lamp head' | 'ground prop' | null => {
  const at = streetBlockCentre(rawAt);
  const crown = streetCrownBox(at);
  return obstacleStreetViolation(
    at,
    crown,
    growBox(crown, STREET_PROP_GAP_M),
    growBox(streetPitBox(at), STREET_PROP_GAP_M),
    obs,
  );
};

const settlementMasonryStreetViolation = (
  at: Xz,
  v: NonNullable<WorldCompiledSettlement['village']>,
): string | null => {
  const reach = TREE_SCALE_TIERS.street.pitWidthM * 0.5 + 0.3;
  if (
    (v.fortification?.towers ?? []).some(
      (t) => Math.hypot(at[0] - t.pos[0], at[1] - t.pos[1]) < t.radius + reach,
    )
  ) {
    return 'tower masonry';
  }
  if (
    (v.fortification?.wallSegments ?? []).some(
      (w) => distToSegment2d(at, w.start, w.end) < w.thickness * 0.5 + reach,
    )
  ) {
    return 'wall masonry';
  }
  if ((v.retainingWalls ?? []).some((w) => distToSegment2d(at, w.start, w.end) < reach)) {
    return 'retaining wall';
  }
  return null;
};

const settlementStreetViolation = (
  at: Xz,
  crown: PlacementBox,
  paddedCrown: PlacementBox,
  pit: PlacementBox,
  paddedPit: PlacementBox,
  s: WorldCompiledSettlement,
): string | null => {
  if (s.placements.some((b) => placementsOverlap(crown, b))) return 'building facade';
  const v = s.village;
  if (!v) return null;
  for (const lane of v.lanes) {
    const carriageway = lane.targetAlias === undefined;
    const target = carriageway ? crown : pit;
    if (polylineHitsBox(target, lane.points, lane.width * 0.5 + PATH_GAP_M)) {
      return carriageway ? 'lane carriageway' : 'door approach';
    }
  }
  const masonryHit = settlementMasonryStreetViolation(at, v);
  if (masonryHit) return masonryHit;
  for (const prop of v.props) {
    const hit = obstacleStreetViolation(at, crown, paddedCrown, paddedPit, prop);
    if (hit) return hit;
  }
  return null;
};

const terrainStreetViolation = (
  at: Xz,
  pit: PlacementBox,
  terrain: StreetTreeTerrainView | undefined,
  groundY: number | undefined,
): string | null => {
  if (!terrain) return null;
  if (groundY !== undefined) {
    const yHit = checkStreetPlantingElevation(at, groundY, terrain);
    if (yHit) return yHit;
  }
  return checkStreetPitTerrain(at, pit, terrain);
};

const roadCarriagewayViolation = (
  crown: PlacementBox,
  roads: readonly WorldCompiledRoad[],
): 'road carriageway' | null =>
  roads.some(
    (road) =>
      road.routeKind !== 'ferry' &&
      polylineHitsBox(crown, road.points, road.width * 0.5 + PATH_GAP_M),
  )
    ? 'road carriageway'
    : null;

const firstSettlementStreetViolation = (
  at: Xz,
  crown: PlacementBox,
  paddedCrown: PlacementBox,
  pit: PlacementBox,
  paddedPit: PlacementBox,
  settlements: readonly WorldCompiledSettlement[],
): string | null => {
  for (const s of settlements) {
    const hit = settlementStreetViolation(at, crown, paddedCrown, pit, paddedPit, s);
    if (hit) return hit;
  }
  return null;
};

const firstExtraObstacleViolation = (
  at: Xz,
  crown: PlacementBox,
  paddedCrown: PlacementBox,
  paddedPit: PlacementBox,
  obstacles: readonly StreetTreeObstacle[],
): string | null => {
  for (const obs of obstacles) {
    const hit = obstacleStreetViolation(at, crown, paddedCrown, paddedPit, obs);
    if (hit) return hit;
  }
  return null;
};

/**
 * Single SSOT street-tier crown and grate-pit clearance check shared by authored POI validation,
 * scatter policy, and audits. Returns the first violated requirement or `null` when clear.
 */
export const streetTreeSiteViolation = (rawAt: Xz, env: StreetTreeCheckEnv): string | null => {
  const at = streetBlockCentre(rawAt);
  const crown = streetCrownBox(at);
  const paddedCrown = growBox(crown, STREET_PROP_GAP_M);
  const pit = streetPitBox(at);
  const paddedPit = growBox(pit, STREET_PROP_GAP_M);
  return (
    terrainStreetViolation(at, pit, env.terrain, env.groundY) ??
    roadCarriagewayViolation(crown, env.roads) ??
    firstSettlementStreetViolation(at, crown, paddedCrown, pit, paddedPit, env.settlements) ??
    firstExtraObstacleViolation(at, crown, paddedCrown, paddedPit, env.extraObstacles ?? [])
  );
};

/** Collects snapped XZ centres of every fixed street-tier tree (settlement dressing + POIs). */
export const fixedStreetTreeCentres = (
  settlements: readonly WorldCompiledSettlement[],
  pois: readonly StreetTreeObstacle[],
): readonly Xz[] => {
  const out: Xz[] = [];
  for (const s of settlements) {
    for (const p of s.village?.props ?? []) {
      if (isStreetTreeAsset(p.asset)) out.push(streetBlockCentre([p.position[0], p.position[2]]));
    }
  }
  for (const p of pois) {
    if (isStreetTreeAsset(p.asset)) out.push(streetBlockCentre([p.position[0], p.position[2]]));
  }
  return out;
};

/** Reciprocal clearance for an obstacle authored or placed after street trees. */
export const firstStreetTreeObstacleViolation = (
  streetTrees: readonly Xz[],
  obstacle: StreetTreeObstacle,
): ReturnType<typeof streetTreeObstacleViolation> => {
  if (
    resolveTreeAsset(obstacle.asset) === null &&
    !isWorldPropAsset(obstacle.asset) &&
    obstacle.kind !== 'tree'
  )
    return null;
  for (const at of streetTrees) {
    const violation = streetTreeObstacleViolation(at, obstacle);
    if (violation) return violation;
  }
  return null;
};

/** Converts a compiled scatter instance into the obstacle view shared by placement and audit. */
export const scatterStreetObstacle = (
  inst: Pick<WorldScatterInstance, 'asset' | 'position' | 'rotationY' | 'scale'>,
): StreetTreeObstacle => ({
  asset: inst.asset,
  position: inst.position,
  facingDeg: (inst.rotationY * 180) / Math.PI,
  scale: inst.scale,
});

const streetObstacleQuery = (
  obs: StreetTreeObstacle,
): { readonly at: Xz; readonly ownReach: number; readonly treeReach: number } | null => {
  const treeId = resolveTreeAsset(obs.asset);
  if (obs.kind === 'tree' || treeId !== null) {
    const at = streetBlockCentre([obs.position[0], obs.position[2]]);
    const ownReach =
      treeId === null
        ? TREE_SCALE_TIERS.street.maxSpreadM * 0.5
        : TREE_SPECIES_META[treeId].maxSpreadM * 0.5;
    const treeReach =
      treeId === null ? TREE_SCALE_TIERS.street.maxSpreadM : neighbouringTreeCrownReach(treeId);
    return { at, ownReach, treeReach };
  }
  if (!isWorldPropAsset(obs.asset)) return null;
  const spec = propSpecOf(obs.asset);
  const scale = Math.max(0, obs.scale ?? 1);
  const ownReach =
    obs.facingDeg === undefined
      ? unorientedPropWidth(spec.half, scale) * 0.5
      : Math.hypot(spec.half[0] * scale * Math.abs(obs.stretchX ?? 1), spec.half[1] * scale);
  return {
    at: [obs.position[0], obs.position[2]],
    ownReach,
    treeReach: ownReach + STREET_CROWN_PAD_REACH,
  };
};

const createStreetTreePointBins = () => {
  const bins = new WorldSpatialBins<{ readonly at: Xz; readonly id?: number }>(
    STREET_TREE_BIN_SPAN_M,
  );
  const trees: { readonly at: Xz; readonly id?: number }[] = [];
  const bounds = { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity };
  return {
    add: (at: Xz, id?: number): void => {
      const entry = id === undefined ? { at } : { at, id };
      bounds.minX = Math.min(bounds.minX, at[0]);
      bounds.maxX = Math.max(bounds.maxX, at[0]);
      bounds.minZ = Math.min(bounds.minZ, at[1]);
      bounds.maxZ = Math.max(bounds.maxZ, at[1]);
      trees.push(entry);
      bins.addPoint(at[0], at[1], entry);
    },
    hits: (candidate: StreetTreeObstacle, excludeId?: number): boolean => {
      if (trees.length === 0) return false;
      const q = streetObstacleQuery(candidate);
      if (!q) return false;
      // A large authored scale cannot make the query visit bins outside the indexed street trees.
      const nearby = {
        minX: Math.max(bounds.minX, q.at[0] - q.treeReach),
        maxX: Math.min(bounds.maxX, q.at[0] + q.treeReach),
        minZ: Math.max(bounds.minZ, q.at[1] - q.treeReach),
        maxZ: Math.min(bounds.maxZ, q.at[1] + q.treeReach),
      };
      return bins.some(
        nearby,
        trees,
        (entry) =>
          (excludeId === undefined || entry.id !== excludeId) &&
          streetTreeObstacleViolation(entry.at, candidate) !== null,
      );
    },
  };
};

export interface StreetTreeObstacleIndex {
  readonly add: (obs: StreetTreeObstacle, id?: number) => void;
  readonly hits: (candidate: StreetTreeObstacle, excludeId?: number) => boolean;
}

/** Shared spatial index for reciprocal inter-scatter street-tree crown and prop clearance. */
export const createStreetTreeObstacleIndex = (): StreetTreeObstacleIndex => {
  const streetTrees = createStreetTreePointBins();
  const obstacles = new WorldReachTieredBins<{
    readonly obs: StreetTreeObstacle;
    readonly id?: number;
  }>(STREET_TREE_BIN_SPAN_M);
  return {
    add: (obs, id) => {
      const q = streetObstacleQuery(obs);
      if (!q) return;
      if (isStreetTreeAsset(obs.asset)) streetTrees.add(q.at, id);
      obstacles.add(q.at[0], q.at[1], q.ownReach, id === undefined ? { obs } : { obs, id });
    },
    hits: (candidate, excludeId) => {
      if (isStreetTreeAsset(candidate.asset)) {
        const at = streetBlockCentre([candidate.position[0], candidate.position[2]]);
        return obstacles.someNear(
          at[0],
          at[1],
          STREET_CROWN_PAD_REACH,
          (entry) =>
            (excludeId === undefined || entry.id !== excludeId) &&
            streetTreeObstacleViolation(at, entry.obs) !== null,
        );
      }
      return streetTrees.hits(candidate, excludeId);
    },
  };
};

const streetTreeScatterExclusion = (
  at: Xz,
  env: StreetTreeCheckEnv,
): 'street crown intersects settlement' | 'street crown clearance' | null => {
  if (
    hitsSettlementFootprint(at[0], at[1], TREE_SCALE_TIERS.street.maxSpreadM * 0.5, env.settlements)
  ) {
    return 'street crown intersects settlement';
  }
  return streetTreeSiteViolation(at, env) ? 'street crown clearance' : null;
};

/** Shares one fixed-obstacle index across the rules of an immutable scatter environment. */
export const createStreetScatterExclusion = (
  settlements: readonly WorldCompiledSettlement[],
  roads: readonly WorldCompiledRoad[],
  pois: readonly StreetTreeObstacle[],
) => {
  const fixedTrees = createLazyValue(() => {
    const index = createStreetTreePointBins();
    for (const at of fixedStreetTreeCentres(settlements, pois)) index.add(at);
    return index;
  });
  const site = { settlements, roads, extraObstacles: pois };
  return (asset: string, wx: number, wz: number, maxScale: number) => {
    if (isStreetTreeAsset(asset)) {
      return streetTreeScatterExclusion(streetBlockCentre([wx, wz]), site);
    }
    if (resolveTreeAsset(asset) === null && !isWorldPropAsset(asset)) return null;
    const candidate: StreetTreeObstacle = { asset, position: [wx, 0, wz], scale: maxScale };
    return fixedTrees().hits(candidate) ? 'street crown clearance' : null;
  };
};

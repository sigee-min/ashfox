import { createLazyValue } from '../../../lazy';
import type { WorldCompiledRoad, WorldCompiledSettlement } from '../contract';
import {
  distSegmentToPlacementBox,
  placementBounds,
  placementsOverlap,
  type PlacementBox,
} from '../footprint';
import { roadClearanceIndex } from '../scatterGeometry';
import { WorldBoundsIndex, radiusBounds } from '../spatialBins';
import { expandBounds, segmentBounds } from './clearance';
import { hitsSettlementFootprint } from '../landUse';
import { sampleVoxelColumnElevation } from '../noise';
import {
  blockCentre,
  growPlacementBox,
  intersectingCells,
  pathHalfClearance,
  PROP_GAP_M,
} from '../siteGeometry';
import { TREE_SCALE_TIERS } from '../treeCatalog';
import { distToSegment2d, gridCellIndex, type VillageTerrainEnv, type Xz } from './contract';
import { STANDARD_FIXTURES, type FixtureCatalog } from './propCatalog';
import { URBAN_ROAD_SURFACE_CODES, surfaceIndexOf } from './regime';
import {
  createStreetTreePointBins,
  indexPoiObstacles,
  isStreetTreeAsset,
  obstacleStreetViolation,
  streetObstacleShape,
  streetCrownBox,
  streetPitBox,
  type StreetTreeObstacle,
} from './streetTreeObstacles';

const ASPHALT_SURFACE = surfaceIndexOf('asphalt');
const URBAN_TRAVEL_SURFACES: ReadonlySet<number> = new Set([
  URBAN_ROAD_SURFACE_CODES.asphaltLaneDashed,
  URBAN_ROAD_SURFACE_CODES.asphaltLaneDashedX,
  URBAN_ROAD_SURFACE_CODES.asphaltCrosswalk,
  URBAN_ROAD_SURFACE_CODES.asphaltCrosswalkX,
  URBAN_ROAD_SURFACE_CODES.laneSolid,
  URBAN_ROAD_SURFACE_CODES.stopBar,
  URBAN_ROAD_SURFACE_CODES.manholeCover,
]);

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

/** Atomically stamps a street tree's grate pit cell when clear of urban motor carriageways. */
export const markStreetTreeGrateCell = (
  env: Pick<VillageTerrainEnv, 'gridSize' | 'size' | 'cellSize' | 'roadSurface' | 'roadMask'>,
  at: Xz,
): void => {
  const idx = gridCellIndex(env, ...at);
  if (isUrbanRoadwayCell(env, idx)) return;
  env.roadMask[idx] = Math.max(env.roadMask[idx]!, 0.82);
  env.roadSurface[idx] = URBAN_ROAD_SURFACE_CODES.treeGrate;
};

export interface StreetTreeTerrainView {
  readonly fixtures?: FixtureCatalog;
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

interface StreetTreeCheckEnv {
  readonly fixtures?: FixtureCatalog;
  readonly settlements: readonly WorldCompiledSettlement[];
  readonly roads: readonly WorldCompiledRoad[];
  readonly poiViolation?: ReturnType<typeof indexPoiObstacles>;
  readonly excludePoiId?: number;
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
  return isUrbanRoadwayCell(terrain, idx) ? 'urban roadway' : null;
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
  for (const { idx } of intersectingCells(terrain, pit)) {
    const hit = isStreetTerrainCellBlocked(terrain, idx);
    if (hit) return hit;
  }
  return null;
};

/** Checks that an authored street-tree planting elevation matches its final ground column. */
export const checkStreetPlantingElevation = (
  rawAt: Xz,
  groundY: number,
  terrain: Pick<StreetTreeTerrainView, 'heights' | 'gridSize' | 'size' | 'chunkSize'>,
): 'planting elevation' | null => {
  const at = blockCentre(rawAt);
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

interface Site {
  readonly at: Xz;
  readonly crown: PlacementBox;
  readonly pit: PlacementBox;
  readonly paddedCrown: PlacementBox;
  readonly paddedPit: PlacementBox;
}

type Checks = WorldBoundsIndex<(site: Site) => string | null>;
type Village = NonNullable<WorldCompiledSettlement['village']>;

const indexMasonry = (checks: Checks, v: Village) => {
  const reach = TREE_SCALE_TIERS.street.pitWidthM * 0.5 + 0.3;
  for (const t of v.fortification?.towers ?? []) {
    checks.add(radiusBounds(...t.pos, t.radius), ({ at }) =>
      Math.hypot(at[0] - t.pos[0], at[1] - t.pos[1]) < t.radius + reach ? 'tower masonry' : null,
    );
  }
  for (const w of v.fortification?.wallSegments ?? []) {
    const half = w.thickness * 0.5;
    checks.add(expandBounds(segmentBounds(w.start, w.end), half), ({ at }) =>
      distToSegment2d(at, w.start, w.end) < half + reach ? 'wall masonry' : null,
    );
  }
  for (const w of v.retainingWalls ?? []) {
    checks.add(segmentBounds(w.start, w.end), ({ at }) =>
      distToSegment2d(at, w.start, w.end) < reach ? 'retaining wall' : null,
    );
  }
};

const indexLanes = (checks: Checks, v: Village) => {
  for (const lane of v.lanes) {
    const margin = pathHalfClearance(lane.width);
    const carriageway = lane.targetAlias === undefined;
    const reason = carriageway ? 'lane carriageway' : 'door approach';
    for (let i = 1; i < lane.points.length; i++) {
      const a = lane.points[i - 1]!,
        b = lane.points[i]!;
      const start: Xz = [a[0], a[2]],
        end: Xz = [b[0], b[2]];
      checks.add(expandBounds(segmentBounds(start, end), margin), ({ crown, pit }) => {
        if (distSegmentToPlacementBox(carriageway ? crown : pit, start, end) < margin)
          return reason;
        return null;
      });
    }
  }
};

const indexSettlement = (checks: Checks, s: WorldCompiledSettlement, fixtures: FixtureCatalog) => {
  for (const b of s.placements)
    checks.add(placementBounds(b), ({ crown }) =>
      placementsOverlap(crown, b) ? 'building facade' : null,
    );
  const v = s.village;
  if (!v) return;
  indexLanes(checks, v);
  indexMasonry(checks, v);
  for (const prop of v.props) {
    const shape = streetObstacleShape(prop, fixtures);
    if (!shape) continue;
    const bounds =
      shape.kind === 'fixture'
        ? placementBounds(shape.box)
        : radiusBounds(...shape.at, shape.species.maxSpreadM / 2);
    checks.add(bounds, ({ at, crown, paddedCrown, paddedPit }) =>
      obstacleStreetViolation(at, crown, paddedCrown, paddedPit, shape),
    );
  }
};

const bySettlement = new WeakMap<
  readonly WorldCompiledSettlement[],
  WeakMap<FixtureCatalog, Checks>
>();

// Insertion order encodes settlement, feature and prop rejection priority across all tiers.
const settlementChecks = (
  settlements: readonly WorldCompiledSettlement[],
  fixtures: FixtureCatalog,
): Checks => {
  const catalogs = bySettlement.get(settlements) ?? new WeakMap<FixtureCatalog, Checks>();
  const cached = catalogs.get(fixtures);
  if (cached) return cached;
  const checks: Checks = new WorldBoundsIndex();
  for (const settlement of settlements) indexSettlement(checks, settlement, fixtures);
  catalogs.set(fixtures, checks);
  bySettlement.set(settlements, catalogs);
  return checks;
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

const staticViolation = (site: Site, env: StreetTreeCheckEnv): string | null => {
  const bounds = placementBounds(site.paddedCrown);
  for (const {
    value: { road, a, b },
  } of roadClearanceIndex(env.roads).query(bounds)) {
    if (road.routeKind === 'ferry' || road.points.length < 2) continue;
    if (
      distSegmentToPlacementBox(site.crown, [a[0], a[2]], [b[0], b[2]]) <
      pathHalfClearance(road.width)
    )
      return 'road carriageway';
  }
  const checks = settlementChecks(env.settlements, env.fixtures ?? STANDARD_FIXTURES);
  for (const { value: check } of checks.query(bounds)) {
    const hit = check(site);
    if (hit) return hit;
  }
  return null;
};

/**
 * Single SSOT street-tier crown and grate-pit clearance check shared by authored POI validation,
 * scatter policy, and audits. Returns the first violated requirement or `null` when clear.
 */
export const streetTreeSiteViolation = (rawAt: Xz, env: StreetTreeCheckEnv): string | null => {
  const at = blockCentre(rawAt);
  const crown = streetCrownBox(at);
  const paddedCrown = growPlacementBox(crown, PROP_GAP_M);
  const pit = streetPitBox(at);
  const paddedPit = growPlacementBox(pit, PROP_GAP_M);
  return (
    terrainStreetViolation(at, pit, env.terrain, env.groundY) ??
    staticViolation({ at, crown, paddedCrown, pit, paddedPit }, env) ??
    env.poiViolation?.(at, env.excludePoiId) ??
    null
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
      if (isStreetTreeAsset(p.asset)) out.push(blockCentre([p.position[0], p.position[2]]));
    }
  }
  for (const p of pois) {
    if (isStreetTreeAsset(p.asset)) out.push(blockCentre([p.position[0], p.position[2]]));
  }
  return out;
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
  fixtures: FixtureCatalog,
) => {
  const fixedTrees = createLazyValue(() => {
    const index = createStreetTreePointBins(fixtures);
    for (const at of fixedStreetTreeCentres(settlements, pois)) index.add(at);
    return index;
  });
  const site = { settlements, roads, poiViolation: indexPoiObstacles(pois, fixtures), fixtures };
  return (asset: string, wx: number, wz: number, maxScale: number) => {
    if (isStreetTreeAsset(asset)) {
      return streetTreeScatterExclusion(blockCentre([wx, wz]), site);
    }
    const candidate: StreetTreeObstacle = { asset, position: [wx, 0, wz], scale: maxScale };
    return fixedTrees().hits(candidate) ? 'street crown clearance' : null;
  };
};

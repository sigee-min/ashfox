import type { WorldCompiledLane, WorldCompiledRoad, WorldVillageProp } from '../contract';
import {
  distSegmentToPlacementBox,
  distToPlacementBox,
  placementBounds,
  placementsOverlap,
  type PlacementBox,
} from '../footprint';
import { PROP_GAP_M, growPlacementBox, pathHalfClearance } from '../siteGeometry';
import { WorldSpatialBins, type WorldXzBounds } from '../spatialBins';
import type { GameplayAnchor, PlannedVillage, VillageTerrainEnv, Xz } from './contract';
import {
  TREE_SCALE_TIERS,
  TREE_SPECIES_META,
  type StreetOrCourtyardSpeciesId,
} from '../treeCatalog';
import { isWorldPropAsset, propSpecOf } from './propCatalog';
import { obstacleStreetViolation, streetCrownBox, streetPitBox } from './streetTreeObstacles';
import { nearbyProtectedBoxes, reservationIndex } from './reservations';

const BIN_SPAN_M = 16;

interface RouteSegment {
  readonly start: Xz;
  readonly end: Xz;
  readonly clearance: number;
  readonly doorApproach: boolean;
  readonly order: number;
}

type RouteQuery = (bounds: WorldXzBounds) => readonly RouteSegment[];

export const expandBounds = (b: WorldXzBounds, by: number): WorldXzBounds => ({
  minX: b.minX - by,
  maxX: b.maxX + by,
  minZ: b.minZ - by,
  maxZ: b.maxZ + by,
});

const segmentBounds = (a: Xz, b: Xz): WorldXzBounds => ({
  minX: Math.min(a[0], b[0]),
  maxX: Math.max(a[0], b[0]),
  minZ: Math.min(a[1], b[1]),
  maxZ: Math.max(a[1], b[1]),
});

export const pointBounds = (at: Xz, reach: number): WorldXzBounds =>
  expandBounds(segmentBounds(at, at), reach);

const binsOf = <T>(values: readonly T[], boundsOf: (value: T) => WorldXzBounds) => {
  const bins = new WorldSpatialBins<T>(BIN_SPAN_M);
  for (const value of values) bins.add(boundsOf(value), value);
  return bins;
};

/** Cover a long diagonal with short padded bounds while retaining its exact endpoints. */
const indexRouteSegment = (
  bins: WorldSpatialBins<RouteSegment>,
  segment: RouteSegment,
  span: number,
): void => {
  const { start, end, clearance } = segment;
  const dx = end[0] - start[0];
  const dz = end[1] - start[1];
  const count = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dz)) / span));
  let a = start;
  for (let i = 1; i <= count; i += 1) {
    const t = i / count;
    const b: Xz = i === count ? end : [start[0] + dx * t, start[1] + dz * t];
    bins.add(expandBounds(segmentBounds(a, b), clearance), segment);
    a = b;
  }
};

class RouteIndex {
  private readonly tiers = new Map<number, WorldSpatialBins<RouteSegment>>();
  private count = 0;

  add(start: Xz, end: Xz, clearance: number, doorApproach: boolean): void {
    // Each padded piece covers a constant number of bins even for very wide roads.
    const span = Math.max(BIN_SPAN_M, 2 ** Math.ceil(Math.log2(clearance)));
    let bins = this.tiers.get(span);
    if (!bins) {
      bins = new WorldSpatialBins(span);
      this.tiers.set(span, bins);
    }
    indexRouteSegment(bins, { start, end, clearance, doorApproach, order: this.count++ }, span);
  }

  query(bounds: WorldXzBounds): readonly RouteSegment[] {
    const segments = new Set<RouteSegment>();
    for (const bins of this.tiers.values()) {
      for (const segment of bins.query(bounds)) segments.add(segment);
    }
    return [...segments].sort((a, b) => a.order - b.order);
  }
}

const indexRoute = (
  index: RouteIndex,
  { points, width }: Pick<WorldCompiledLane, 'points' | 'width'>,
  doorApproach: boolean,
): void => {
  const clearance = pathHalfClearance(width);
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1]!;
    const b = points[i]!;
    index.add([a[0], a[2]], [b[0], b[2]], clearance, doorApproach);
  }
};

const roadIndices = new WeakMap<
  VillageTerrainEnv,
  { readonly roads: readonly WorldCompiledRoad[]; readonly query: RouteQuery }
>();

/** The transient terrain pass shares one road lookup with all of its villages. */
export const dressingRoads = (
  env: VillageTerrainEnv,
  roads: readonly WorldCompiledRoad[],
): RouteQuery => {
  const cached = roadIndices.get(env);
  if (cached?.roads === roads) return cached.query;
  const index = new RouteIndex();
  for (const road of roads) {
    if (road.routeKind !== 'ferry') indexRoute(index, road, false);
  }
  const query: RouteQuery = (bounds) => index.query(bounds);
  roadIndices.set(env, { roads, query });
  return query;
};

interface PlacedBlocker {
  readonly prop: WorldVillageProp;
  readonly box: PlacementBox;
  readonly spec: ReturnType<typeof propSpecOf>;
}

const blockerOf = (prop: WorldVillageProp): PlacedBlocker | null => {
  if (!isWorldPropAsset(prop.asset)) return null;
  const spec = propSpecOf(prop.asset);
  const { half } = spec;
  return {
    prop,
    spec,
    box: {
      position: prop.position,
      facingDeg: prop.facingDeg,
      footprint: [half[0] * 2 * (prop.stretchX ?? 1), half[1] * 2],
    },
  };
};

const wallBounds = (wall: { readonly start: Xz; readonly end: Xz; readonly thickness: number }) =>
  expandBounds(segmentBounds(wall.start, wall.end), wall.thickness * 0.5);

/** One dressing pass owns the ordered output and its private clearance bins. */
export const createDressingClearance = (
  village: Pick<PlannedVillage, 'entries' | 'fortification' | 'retainingWalls'>,
  lanes: readonly WorldCompiledLane[],
  queryRoads: RouteQuery,
  keepClear: readonly PlacementBox[],
  anchors: readonly GameplayAnchor[] = [],
) => {
  const routes = new RouteIndex();
  for (const lane of lanes) indexRoute(routes, lane, lane.targetAlias !== undefined);
  const buildings = binsOf(village.entries, (entry) => placementBounds(entry.placement));
  const towers = binsOf(village.fortification?.towers ?? [], (t) => pointBounds(t.pos, t.radius));
  const walls = binsOf(village.fortification?.wallSegments ?? [], wallBounds);
  const retaining = binsOf(village.retainingWalls, wallBounds);
  const protectedBoxes = binsOf(keepClear, placementBounds);
  const reservations = reservationIndex(anchors);
  const ground = new WorldSpatialBins<PlacementBox>(BIN_SPAN_M);
  const blockers = new WorldSpatialBins<PlacedBlocker>(BIN_SPAN_M);
  const trees = new WorldSpatialBins<Xz>(BIN_SPAN_M);
  for (const a of anchors) {
    if (a.kind !== 'crownPit') continue;
    trees.add(pointBounds(a.at, 0), a.at);
    ground.add(placementBounds(a.pit), a.pit);
  }
  const props: WorldVillageProp[] = [];
  const record = (prop: WorldVillageProp): void => {
    const blocker = blockerOf(prop);
    if (blocker) blockers.add(placementBounds(blocker.box), blocker);
    if (prop.kind === 'tree') {
      const at: Xz = [prop.position[0], prop.position[2]];
      trees.add(pointBounds(at, 0), at);
    }
    props.push(prop);
  };
  return {
    props: props as readonly WorldVillageProp[],
    clearance: {
      reservations,
      routes: (bounds: WorldXzBounds) => routes.query(bounds).concat(queryRoads(bounds)),
      buildings: (bounds: WorldXzBounds) => buildings.query(bounds),
      towers: (bounds: WorldXzBounds) => towers.query(bounds),
      walls: (bounds: WorldXzBounds) => walls.query(bounds),
      retaining: (bounds: WorldXzBounds) => retaining.query(bounds),
      protectedBoxes: (box: PlacementBox) =>
        protectedBoxes.query(placementBounds(box)).concat(nearbyProtectedBoxes(reservations, box)),
      ground: (box: PlacementBox) => ground.query(placementBounds(box)),
      blockers: (box: PlacementBox) => blockers.query(placementBounds(box)),
      trees: (bounds: WorldXzBounds) => trees.query(bounds),
      recordMount: record,
      recordGround: (box: PlacementBox, prop: WorldVillageProp) => {
        ground.add(placementBounds(box), box);
        record(prop);
      },
    },
  };
};

type Clearance = ReturnType<typeof createDressingClearance>['clearance'];

export const boxHitsPath = (
  clearance: Clearance,
  box: PlacementBox,
  includeDoorApproaches: boolean,
): boolean =>
  clearance
    .routes(placementBounds(box))
    .some(
      ({ start, end, clearance: margin, doorApproach }) =>
        (includeDoorApproaches || !doorApproach) &&
        distSegmentToPlacementBox(box, start, end) < margin,
    );

/** Reciprocal clearance for a streetlight placed after a street tree. */
export const lampCrowdsTree = (clearance: Clearance, lamp: PlacementBox, gap: number): boolean => {
  const spread = TREE_SCALE_TIERS.street.maxSpreadM;
  return clearance
    .trees(expandBounds(placementBounds(lamp), spread / 2 + gap))
    .some((at) => placementsOverlap(growPlacementBox(streetCrownBox(at), gap), lamp));
};

const streetCrownBlocked = (clearance: Clearance, at: Xz, spread: number, gap: number): boolean => {
  const crown = streetCrownBox(at);
  const padded = growPlacementBox(crown, gap);
  const paddedPit = growPlacementBox(streetPitBox(at), PROP_GAP_M);
  return (
    boxHitsPath(clearance, crown, false) ||
    clearance.reservations.someNear(
      ...at,
      spread / 2 + gap,
      (a) =>
        a.kind !== 'point' && obstacleStreetViolation(at, crown, padded, paddedPit, a) !== null,
    ) ||
    clearance
      .buildings(placementBounds(crown))
      .some((e) => placementsOverlap(crown, e.placement)) ||
    clearance
      .blockers(padded)
      .some((b) => b.prop.asset === 'modern_streetlight' && placementsOverlap(padded, b.box)) ||
    clearance
      .trees(pointBounds(at, spread))
      .some((other) => placementsOverlap(crown, streetCrownBox(other)))
  );
};

/** Full-crown clearance for every settlement tree, checked on its final block-centred site. */
export const treeCrownBlocked = (
  clearance: Clearance,
  at: Xz,
  asset: StreetOrCourtyardSpeciesId,
  lampGap: number,
): boolean => {
  const tier = TREE_SPECIES_META[asset].tier;
  const spread = TREE_SCALE_TIERS[tier].maxSpreadM;
  if (tier === 'street') return streetCrownBlocked(clearance, at, spread, lampGap);
  return (
    clearance
      .buildings(pointBounds(at, spread / 2))
      .some((e) => distToPlacementBox(e.placement, ...at) < spread / 2) ||
    clearance
      .trees(pointBounds(at, spread))
      .some(([x, z]) => Math.hypot(x - at[0], z - at[1]) < spread)
  );
};

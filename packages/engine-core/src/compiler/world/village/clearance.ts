import { streetZone } from '../../../../../library/sdk/language/world';
import { emptyGrowth, type Growth } from '../growth';
import type { WorldCompiledLane, WorldCompiledRoad, WorldVillageProp } from '../contract';
import {
  distSegmentToPlacementBox,
  distToPlacementBox,
  indexPlacementBounds,
  placementBounds,
  placementsOverlap,
  type PlacementBox,
} from '../footprint';
import { PROP_GAP_M, growPlacementBox, pathHalfClearance } from '../siteGeometry';
import { WorldBoundsIndex, WorldSpatialBins, type WorldXzBounds } from '../spatialBins';
import type { GameplayAnchor, PlannedVillage, StreetEdge, VillageTerrainEnv, Xz } from './contract';
import { type StreetOrCourtyardSpeciesId } from '../treeCatalog';
import { fixtureSpecOf, type FixtureCatalog } from './propCatalog';
import {
  crownsOverlap,
  streetObstacleShape,
  type TreeObstacle,
  fixtureShape,
  obstacleStreetViolation,
  streetCrownBox,
  streetPitBox,
} from './streetTreeObstacles';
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

export const segmentBounds = (a: Xz, b: Xz): WorldXzBounds => ({
  minX: Math.min(a[0], b[0]),
  maxX: Math.max(a[0], b[0]),
  minZ: Math.min(a[1], b[1]),
  maxZ: Math.max(a[1], b[1]),
});

export const pointBounds = (at: Xz, reach: number): WorldXzBounds =>
  expandBounds(segmentBounds(at, at), reach);

interface ClearanceSegment {
  readonly a: Xz;
  readonly b: Xz;
  readonly halfClear: number;
  readonly owners: readonly string[];
}

export class ClearanceIndex {
  private readonly segments = new WorldBoundsIndex<ClearanceSegment>();

  add(segment: ClearanceSegment): void {
    const pad = segment.halfClear * Math.SQRT2;
    this.segments.add(expandBounds(segmentBounds(segment.a, segment.b), pad), segment);
  }

  hits(box: PlacementBox, extra = 0, excludeOwner?: string): boolean {
    const bounds = placementBounds(extra ? growPlacementBox(box, extra) : box);
    return this.segments.query(bounds).some(({ value: s }) => {
      if (excludeOwner !== undefined && s.owners.includes(excludeOwner)) return false;
      return distSegmentToPlacementBox(growPlacementBox(box, s.halfClear + extra), s.a, s.b) === 0;
    });
  }
}

const streets = new WeakMap<readonly StreetEdge[], { index: ClearanceIndex; count: number }>();

export const boxHitsStreet = (
  box: PlacementBox,
  edges: readonly StreetEdge[],
  extra = 0.15,
): boolean => {
  let state = streets.get(edges);
  if (!state) {
    state = { index: new ClearanceIndex(), count: 0 };
    streets.set(edges, state);
  }
  while (state.count < edges.length) {
    const edge = edges[state.count++]!;
    const halfClear = edge.width / 2;
    const start = edge.points.length === 1 ? 0 : 1;
    for (let i = start; i < edge.points.length; i++) {
      const b = edge.points[i]!;
      state.index.add({ a: edge.points[i - 1] ?? b, b, halfClear, owners: [] });
    }
  }
  return state.index.hits(box, extra);
};

type Entries = PlannedVillage['entries'];
const streetPlacements = new WeakMap<
  Entries,
  ReturnType<typeof indexPlacementBounds<Entries[number]>>
>();

// Final placements are cardinal, so expanding the query by the exact margin
// covers the rotated footprint. Planning and door connectors share one index.
export const nearbyStreetPlacements = (entries: Entries, a: Xz, b: Xz, margin: number) => {
  let query = streetPlacements.get(entries);
  if (!query) {
    query = indexPlacementBounds(entries, 0);
    streetPlacements.set(entries, query);
  }
  return query(expandBounds(segmentBounds(a, b), margin));
};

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
  readonly blocksCrown: boolean;
  readonly prop: WorldVillageProp;
  readonly box: PlacementBox;
  readonly spec: FixtureCatalog[string];
}

const blockerOf = (prop: WorldVillageProp, fixtures: FixtureCatalog): PlacedBlocker | null => {
  const spec = fixtureSpecOf(fixtures, prop.asset);
  return spec ? { prop, spec, ...fixtureShape(prop, spec) } : null;
};

const wallBounds = (wall: { readonly start: Xz; readonly end: Xz; readonly thickness: number }) =>
  expandBounds(segmentBounds(wall.start, wall.end), wall.thickness * 0.5);

const generatedTree = (
  prop: WorldVillageProp,
  fixtures: FixtureCatalog,
  growth: Growth,
): TreeObstacle => {
  const tree = streetObstacleShape(prop, fixtures, growth);
  if (!tree || tree.kind === 'fixture') throw new Error(`Unknown village tree ${prop.asset}`);
  return tree;
};

const treeBounds = (tree: TreeObstacle) => pointBounds(tree.at, tree.species.maxSpreadM / 2);

interface FixedTrees {
  readonly trees: Pick<WorldSpatialBins<TreeObstacle>, 'query'>;
  readonly pits: Pick<WorldSpatialBins<PlacementBox>, 'query'>;
}
const fixedByInventory = new WeakMap<readonly GameplayAnchor[], FixedTrees>();

const fixedTrees = (anchors: readonly GameplayAnchor[]): FixedTrees => {
  const cached = fixedByInventory.get(anchors);
  if (cached) return cached;
  const trees = new WorldSpatialBins<TreeObstacle>(BIN_SPAN_M);
  const pits = new WorldSpatialBins<PlacementBox>(BIN_SPAN_M);
  for (const a of anchors) {
    if (a.kind === 'crownPit' || a.kind === 'tree') trees.add(treeBounds(a), a);
    if (a.kind === 'crownPit') pits.add(placementBounds(a.pit), a.pit);
  }
  const fixed = { trees, pits };
  fixedByInventory.set(anchors, fixed);
  return fixed;
};

/** One dressing pass owns the ordered output and its private clearance bins. */
export const createDressingClearance = (
  village: Pick<PlannedVillage, 'entries' | 'fortification' | 'retainingWalls'>,
  lanes: readonly WorldCompiledLane[],
  queryRoads: RouteQuery,
  keepClear: readonly PlacementBox[],
  anchors: readonly GameplayAnchor[] = [],
  fixtures: FixtureCatalog = {},
  growth: Growth = emptyGrowth,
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
  const trees = new WorldSpatialBins<TreeObstacle>(BIN_SPAN_M);
  const fixed = fixedTrees(anchors);
  const props: WorldVillageProp[] = [];
  const record = (prop: WorldVillageProp): void => {
    const blocker = blockerOf(prop, fixtures);
    if (blocker) blockers.add(placementBounds(blocker.box), blocker);
    if (prop.kind === 'tree') {
      const tree = generatedTree(prop, fixtures, growth);
      trees.add(treeBounds(tree), tree);
    }
    props.push(prop);
  };
  return {
    props: props as readonly WorldVillageProp[],
    clearance: {
      fixtures,
      growth,
      reservations,
      routes: (bounds: WorldXzBounds) => routes.query(bounds).concat(queryRoads(bounds)),
      buildings: (bounds: WorldXzBounds) => buildings.query(bounds),
      towers: (bounds: WorldXzBounds) => towers.query(bounds),
      walls: (bounds: WorldXzBounds) => walls.query(bounds),
      retaining: (bounds: WorldXzBounds) => retaining.query(bounds),
      protectedBoxes: (box: PlacementBox) =>
        protectedBoxes.query(placementBounds(box)).concat(nearbyProtectedBoxes(reservations, box)),
      ground: (box: PlacementBox) => {
        const bounds = placementBounds(box);
        return fixed.pits.query(bounds).concat(ground.query(bounds));
      },
      blockers: (box: PlacementBox) => blockers.query(placementBounds(box)),
      trees: (bounds: WorldXzBounds) => fixed.trees.query(bounds).concat(trees.query(bounds)),
      generatedTrees: (bounds: WorldXzBounds) => trees.query(bounds),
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

/** Reciprocal clearance for a streetlight placed after a tree. */
export const lampCrowdsTree = (clearance: Clearance, lamp: PlacementBox, gap: number): boolean => {
  return clearance
    .trees(expandBounds(placementBounds(lamp), gap))
    .some((tree) =>
      tree.kind === 'crownPit'
        ? placementsOverlap(growPlacementBox(tree.crown, gap), lamp)
        : distToPlacementBox(lamp, ...tree.at) < tree.radius + gap,
    );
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
        a.kind === 'fixture' && obstacleStreetViolation(at, crown, padded, paddedPit, a) !== null,
    ) ||
    clearance
      .buildings(placementBounds(crown))
      .some((e) => placementsOverlap(crown, e.placement)) ||
    clearance.blockers(padded).some((b) => b.blocksCrown && placementsOverlap(padded, b.box)) ||
    clearance.trees(placementBounds(crown)).some((other) => crownsOverlap(at, crown, other))
  );
};

/** Full-crown clearance for every settlement tree, checked on its final block-centred site. */
export const treeCrownBlocked = (
  clearance: Clearance,
  at: Xz,
  asset: StreetOrCourtyardSpeciesId,
  lampGap: number,
): boolean => {
  const { tier, maxSpreadM: spread } = clearance.growth.species[asset]!;
  if (tier === streetZone) return streetCrownBlocked(clearance, at, spread, lampGap);
  const radius = spread / 2;
  const reach = radius + lampGap;
  const bounds = pointBounds(at, radius);
  const hitsLamp = (box: PlacementBox) => distToPlacementBox(box, ...at) < reach;
  return (
    clearance.buildings(bounds).some((e) => distToPlacementBox(e.placement, ...at) < radius) ||
    clearance.trees(bounds).some((other) => crownsOverlap(at, radius, other)) ||
    clearance.reservations.someNear(
      ...at,
      reach,
      (a) => a.kind === 'fixture' && a.blocksCrown && hitsLamp(a.box),
    ) ||
    clearance
      .blockers({ position: [at[0], 0, at[1]], facingDeg: 0, footprint: [2 * reach, 2 * reach] })
      .some((b) => b.blocksCrown && hitsLamp(b.box))
  );
};

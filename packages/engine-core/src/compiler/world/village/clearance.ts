import { streetZone } from '../../../../../library/sdk/language/world';
import type { WorldAmbienceEnclosure } from '../../../../../library/sdk/spec/ambience';
import { MinHeap } from '../../../math/minHeap';
import type { SourceSpan } from '../../../project/source/contract';
import { MAX_WALL_GAP } from '../../../project/structure/roomSchema';
import type { WorldSettlementSpec, WorldSourceUnit } from '../../../project/world/contract';
import { failWorldImport } from '../../../project/world/parseSpec';
import type { BuildingTraits } from '../../structure/tiles/catalog';
import type {
  FixtureCatalog,
  SettlementTheme,
  WorldCompiledFortification,
  WorldCompiledLane,
  WorldCompiledParcel,
  WorldCompiledPlacement,
  WorldCompiledRetainingWall,
  WorldCompiledRoad,
  WorldInfrastructureCollider,
  WorldScatterInstance,
  WorldSiteRejection,
  WorldStructureCatalog,
  WorldStructureRef,
  WorldVillageProp,
} from '../contract';
import {
  emptyGrowth,
  type Growth,
  resolveTreeAsset,
  type StreetOrCourtyardSpeciesId,
} from '../flora';
import { TREE_SCALE_TIERS } from '../contract';
import {
  type BinEntry,
  ClearanceIndex,
  distSegmentToPlacementBox,
  distToPlacementBox,
  growPlacementBox,
  indexPlacementBounds,
  pathHalfClearance,
  placementBounds,
  type PlacementBox,
  placementCenter,
  placementCorners,
  placementsOverlap,
  PROP_GAP_M,
  WorldBoundsIndex,
  WorldReachTieredBins,
  WorldSpatialBins,
  type WorldXzBounds,
} from '../footprint';
import type { StreetObstacleShape, StreetProbe, VillageTerrainEnv, Xz } from './contract';
import {
  type DistrictZoning,
  doorThresholdOf,
  type GameplayAnchor,
  measureSiteTerrain,
  type PlannedPlacementEntry,
  type PlannedVillage,
  type PlanningContext,
  requiredWallGap,
  type ResolvedTowerStack,
  resolveTowerStack,
  snapCardinalDeg,
  type StreetEdge,
  structureTop,
} from './contract';
import { blocksStreetCrown, fixtureSpecOf } from './fixtures';

/** The settlement's integer site lattice in nearest-plaza order, clipped to the terrain square. */
export function* openGroundPoints(
  at: Xz,
  radius: number,
  plaza: Xz,
  terrainSize: number,
): Generator<Xz> {
  const reach = Math.floor(radius);
  const edge = Math.floor(terrainSize / 2);
  const [x, z] = [Math.round(at[0]), Math.round(at[1])];
  const minX = Math.max(-edge, x - reach);
  const maxX = Math.min(edge, x + reach);
  const minZ = Math.max(-edge, z - reach);
  const maxZ = Math.min(edge, z + reach);
  const width = maxX - minX + 1;
  const height = maxZ - minZ + 1;
  if (Math.min(width, height) <= 0) return;

  const startX = Math.max(minX, Math.min(maxX, Math.round(plaza[0])));
  const heap = new MinHeap(2 * height);
  const push = (cx: number, cz: number): void => {
    const index = (cz - minZ) * width + (cx - minX);
    heap.push(index, Math.hypot(cx - plaza[0], cz - plaza[1]));
  };
  const pointAt = (index: number): Xz => [minX + (index % width), minZ + Math.floor(index / width)];
  for (let row = minZ; row <= maxZ; row += 1) push(startX, row);

  // Each row expands outward from its closest point. The heap holds at most two entries per row.
  // Group exact score ties to retain the old row-major order without sorting all the sites.
  const tied: number[] = [];
  let score = -1;
  while (heap.size > 0) {
    const index = heap.popIndex();
    const distance = heap.lastPriority;
    if (distance !== score) {
      for (const equal of tied.sort((a, b) => a - b)) yield pointAt(equal);
      tied.length = 0;
      score = distance;
    }
    tied.push(index);
    const cx = minX + (index % width);
    const cz = minZ + Math.floor(index / width);
    if (cx <= startX && cx > minX) push(cx - 1, cz);
    if (cx >= startX && cx < maxX) push(cx + 1, cz);
  }
  for (const equal of tied.sort((a, b) => a - b)) yield pointAt(equal);
}
export const parcelBox = (
  p: Pick<WorldCompiledParcel, 'center' | 'streetFacingDeg' | 'width' | 'depth'>,
): PlacementBox => ({
  position: [p.center[0], 0, p.center[1]],
  facingDeg: p.streetFacingDeg,
  footprint: [p.width, p.depth],
});

/** Keep the graph's live entry list and the bounds used by site probes in the same order. */
export class LocalSites {
  private readonly buildings: PlannedPlacementEntry[] = [];
  private readonly lots: WorldCompiledParcel[] = [];
  private placements = new WorldBoundsIndex<WorldCompiledPlacement>();
  private readonly plots = new WorldBoundsIndex<PlacementBox>();

  get entries(): readonly PlannedPlacementEntry[] {
    return this.buildings;
  }

  get parcels(): readonly WorldCompiledParcel[] {
    return this.lots;
  }

  addEntry(entry: PlannedPlacementEntry): void {
    this.buildings.push(entry);
    this.placements.add(placementBounds(entry.placement), entry.placement);
  }

  addParcel(parcel: WorldCompiledParcel): void {
    this.lots.push(parcel);
    const box = parcelBox(parcel);
    this.plots.add(placementBounds(box), box);
  }

  sortEntries(order: ReadonlyMap<string, number>): void {
    this.buildings.sort(
      (a, b) => (order.get(a.placement.alias) ?? 0) - (order.get(b.placement.alias) ?? 0),
    );
    this.placements = new WorldBoundsIndex();
    for (const { placement } of this.buildings)
      this.placements.add(placementBounds(placement), placement);
  }

  hitsParcel(box: PlacementBox): boolean {
    return this.plots.some(placementBounds(box), (other) => placementsOverlap(box, other));
  }

  some(
    box: PlacementBox,
    accept: (placement: WorldCompiledPlacement, bounds: WorldXzBounds) => boolean,
  ): boolean {
    return this.placements
      .query(placementBounds(box))
      .some(({ value, bounds }) => accept(value, bounds));
  }
}
export interface EnclosureIndex extends Pick<
  WorldSpatialBins<WorldAmbienceEnclosure>,
  'at' | 'query'
> {
  readonly size: number;
}

const ENCLOSURE_BIN_M = 16;

export const indexEnclosures = (enclosures: readonly WorldAmbienceEnclosure[]): EnclosureIndex => {
  // A cave may dwarf the world. Store its minimum corner once, regardless of its area.
  const bins = new WorldReachTieredBins<BinEntry<WorldAmbienceEnclosure>>(ENCLOSURE_BIN_M);
  enclosures.forEach((value, order) => {
    const { min, max } = value;
    const reach = Math.max(max[0] - min[0], max[2] - min[2]);
    bins.add(min[0], min[2], reach, { order, value });
  });
  const spans = bins.spansFrom(0);
  const candidates = ({ minX, maxX, minZ, maxZ }: WorldXzBounds) =>
    spans
      .flatMap((span) => bins.queryTier(span, { minX: minX - span, maxX, minZ: minZ - span, maxZ }))
      .sort((a, b) => a.order - b.order);
  return {
    size: enclosures.length,
    at: (x, z) => candidates({ minX: x, maxX: x, minZ: z, maxZ: z }),
    query: (bounds) => candidates(bounds).map(({ value }) => value),
  };
};
const segCollider = (
  id: string,
  kind: WorldInfrastructureCollider['kind'],
  a: Xz,
  b: Xz,
  botY: number,
  topY: number,
  thickness: number,
): WorldInfrastructureCollider => {
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const len = Math.max(0.5, Math.hypot(dx, dz));
  const yawDeg = ((Math.atan2(dx, dz) * 180) / Math.PI + 360) % 360;
  const halfH = Math.max(0.5, (topY - botY) * 0.5);
  return {
    id,
    kind,
    center: [(a[0] + b[0]) * 0.5, botY + halfH, (a[1] + b[1]) * 0.5],
    halfExtents: [thickness * 0.5, halfH, len * 0.5],
    yawDeg,
  };
};

const appendFortColliders = (
  fort: WorldCompiledFortification,
  out: WorldInfrastructureCollider[],
): void => {
  for (const ws of fort.wallSegments) {
    out.push(
      segCollider(`col_${ws.id}`, 'wall', ws.start, ws.end, ws.baseY, ws.topY, ws.thickness),
    );
  }
  for (const t of fort.towers) {
    const halfH = Math.max(1, (t.topY - t.baseY) * 0.5);
    out.push({
      id: `col_${t.id}`,
      kind: 'tower',
      center: [t.pos[0], t.baseY + halfH, t.pos[1]],
      halfExtents: [t.radius, halfH, t.radius],
      yawDeg: 0,
    });
  }
  for (const g of fort.gatehouses) {
    out.push({
      id: `col_${g.id}_lintel`,
      kind: 'gate_lintel',
      center: [g.pos[0], g.baseY + 8.0, g.pos[1]],
      halfExtents: [g.portalWidth * 0.5 + 1.0, 2.5, 2.2],
      yawDeg: g.facingDeg,
    });
  }
};

/** Box colliders for settlement retaining walls, curtain walls, towers and gate lintels. */
export const buildLotColliders = (
  walls: readonly WorldCompiledRetainingWall[],
  fort: WorldCompiledFortification | undefined,
): readonly WorldInfrastructureCollider[] => {
  const out: WorldInfrastructureCollider[] = [];
  for (const w of walls) {
    out.push(
      segCollider(`col_${w.id}`, 'retaining_wall', w.start, w.end, w.bottomY, w.topY, w.thickness),
    );
  }
  if (fort) appendFortColliders(fort, out);
  return out;
};
const GENERIC_POI_RADIUS_M = 1.5;

const anchorsBySource = new WeakMap<
  WorldSourceUnit,
  { growth: Growth; fixtures: FixtureCatalog; anchors: readonly GameplayAnchor[] }
>();

const indices = new WeakMap<readonly GameplayAnchor[], WorldReachTieredBins<GameplayAnchor>>();

const point = (at: Xz, radius: number): GameplayAnchor => ({
  kind: 'point',
  at,
  radius,
});

/** POI elevation is sampled after planning. All horizontal transforms are already final. */
export const collectGameplayAnchors = (
  source: WorldSourceUnit,
  fixtures: FixtureCatalog = {},
  growth: Growth = emptyGrowth,
): readonly GameplayAnchor[] => {
  const cached = anchorsBySource.get(source);
  if (cached?.fixtures === fixtures && cached.growth === growth) return cached.anchors;
  const anchors = [
    ...source.pois.flatMap((p) => {
      const shape = streetObstacleShape(
        {
          asset: p.asset,
          position: p.at,
          scale: p.scale,
          facingDeg: p.facingDeg,
        },
        fixtures,
        growth,
      );
      // A small fixture still needs the original gameplay approach space.
      const approach = point([p.at[0], p.at[2]], GENERIC_POI_RADIUS_M);
      if (!shape) return [approach];
      return shape.kind === 'fixture' ? [approach, shape] : [shape];
    }),
    ...source.caves.map((c) => point([c.entrance[0], c.entrance[2]], c.radius + 2)),
    ...source.landmarks.map((l) => point([l.at[0], l.at[2]], 3)),
  ];
  anchorsBySource.set(source, { fixtures, anchors, growth });
  return anchors;
};

const reach = (box: PlacementBox) => Math.hypot(...box.footprint) / 2;

type ReservationIndex = Pick<
  WorldReachTieredBins<GameplayAnchor>,
  'someNear' | 'spansFrom' | 'queryTier'
>;

const reservationIndex = (anchors: readonly GameplayAnchor[]): ReservationIndex => {
  const cached = indices.get(anchors);
  if (cached) return cached;
  const bins = new WorldReachTieredBins<GameplayAnchor>(16);
  for (const a of anchors) {
    if (a.kind === 'fixture') bins.add(a.box.position[0], a.box.position[2], reach(a.box), a);
    else bins.add(...a.at, a.kind === 'crownPit' ? reach(a.crown) : a.radius, a);
  }
  indices.set(anchors, bins);
  return bins;
};

export const hitsGameplayAnchor = (
  anchors: readonly GameplayAnchor[],
  box: PlacementBox,
): boolean =>
  reservationIndex(anchors).someNear(box.position[0], box.position[2], reach(box), (a) => {
    if (a.kind === 'crownPit') return placementsOverlap(a.crown, box);
    if (a.kind === 'fixture') return placementsOverlap(a.box, box);
    return distToPlacementBox(box, ...a.at) < a.radius;
  });

const protectedAnchorBox = (a: GameplayAnchor): PlacementBox => {
  if (a.kind === 'crownPit') return a.pit;
  if (a.kind === 'fixture') return a.box;
  const span = (a.kind === 'point' ? a.radius : GENERIC_POI_RADIUS_M) * 2;
  return {
    position: [a.at[0], 0, a.at[1]],
    facingDeg: 0,
    footprint: [span, span],
  };
};

/** Query by reach so even oversized authored fixtures occupy a single bin each. */
const nearbyProtectedBoxes = (
  index: ReservationIndex,
  box: PlacementBox,
): readonly PlacementBox[] => {
  const [x, , z] = box.position;
  const pad = reach(box);
  const result: PlacementBox[] = [];
  for (const span of index.spansFrom(0)) {
    const r = span + pad;
    for (const a of index.queryTier(span, { minX: x - r, maxX: x + r, minZ: z - r, maxZ: z + r })) {
      result.push(protectedAnchorBox(a));
    }
  }
  return result;
};
const streets = new WeakMap<readonly StreetEdge[], { index: ClearanceIndex; count: number }>();

/** Side streets only append edges to the same graph during a placement pass. */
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
export class PriorPlacements {
  private readonly bins = new WorldSpatialBins<WorldCompiledPlacement>(16);

  add(placement: WorldCompiledPlacement): void {
    this.bins.add(placementBounds(growPlacementBox(placement, MAX_WALL_GAP)), placement);
  }

  some(box: PlacementBox, accept: (p: WorldCompiledPlacement) => boolean): boolean {
    return this.bins.someInOrder(placementBounds(box), accept);
  }
}

/** Everything a site decision reads, shared by authored, infill and farm placement. */
export interface SitePlanCtx {
  readonly spec: WorldSettlementSpec;
  readonly env: VillageTerrainEnv;
  readonly theme: SettlementTheme;
  readonly zoning: DistrictZoning;
  readonly plazaCenter: Xz;
  readonly plazaRadius: number;
  readonly plazaElevation: number;
  /** Level the finished ground will have at a spot before any building stands on it. */
  readonly gradeAt: (at: Xz) => number;
  readonly nearestStreet: StreetProbe;
  readonly edges: readonly StreetEdge[];
  readonly local: LocalSites;
  readonly prior: Pick<PriorPlacements, 'some'>;
  readonly world: Pick<PlanningContext, 'keepouts' | 'corridors'>;
  readonly anchors: readonly GameplayAnchor[];
}

export interface SiteBox extends PlacementBox {
  readonly height?: number;
  readonly doorThreshold: Xz;
  readonly facingDeg: 0 | 90 | 180 | 270;
  readonly building?: BuildingTraits;
}

/** Aligned footprint box a building would occupy at `(cx, cz)`. */
export const siteBoxAt = (
  env: VillageTerrainEnv,
  cx: number,
  cz: number,
  facing: number,
  req: Pick<BuildingRequest, 'footprint' | 'building' | 'structureRef' | 'towerStack'>,
): SiteBox => {
  const facingDeg = snapCardinalDeg(facing);
  const [x, z] = placementCenter(env, [cx, cz], req.footprint, facingDeg);
  return {
    position: [x, 0, z],
    height: req.towerStack?.totalHeight ?? (req.structureRef ? structureTop(req.structureRef) : 0),
    doorThreshold: doorThresholdOf([x, z], facingDeg, req.footprint, 1.5, req.structureRef),
    facingDeg,
    footprint: req.footprint,
    ...(req.building ? { building: req.building } : {}),
  };
};

const crowdsNeighbor = (
  site: SiteBox,
  other: WorldCompiledPlacement,
  theme: SitePlanCtx['zoning']['theme'],
): boolean => {
  const gap = requiredWallGap(site, other, theme);
  return placementsOverlap(site, growPlacementBox(other, gap));
};

const isOutsideRadius = (spec: WorldSettlementSpec, box: PlacementBox): boolean =>
  placementCorners(box).some(
    ([x, z]) => Math.hypot(x - spec.at[0], z - spec.at[1]) > spec.radius + 1e-6,
  );

/**
 * The one clearance test for auto-placed buildings. The authored radius is a hard bound on the
 * whole footprint; `null` means the site is free.
 */
const fitsDistrict = ({ select }: DistrictZoning, site: SiteBox) =>
  !select || select(site.position)?.accepts(site.building?.tags ?? [], site.height ?? 0);

export const siteRejection = (ctx: SitePlanCtx, site: SiteBox): WorldSiteRejection | null => {
  if (!fitsDistrict(ctx.zoning, site)) return 'district';
  if (isOutsideRadius(ctx.spec, site)) return 'outside_radius';
  const [cx, cz] = ctx.plazaCenter;
  if (distToPlacementBox(site, cx, cz) < ctx.plazaRadius + 1.5) return 'plaza';
  if (
    ctx.local.some(growPlacementBox(site, MAX_WALL_GAP), (p) =>
      crowdsNeighbor(site, p, ctx.zoning.theme),
    ) ||
    ctx.prior.some(site, (p) => crowdsNeighbor(site, p, ctx.zoning.theme))
  ) {
    return 'building';
  }
  if (ctx.local.hitsParcel(site)) return 'lot';
  if (hitsGameplayAnchor(ctx.anchors, site)) return 'anchor';
  if (boxHitsStreet(site, ctx.edges)) return 'street';
  if (ctx.world.corridors.hits(site, 0, ctx.spec.name)) return 'road_corridor';
  if (ctx.world.keepouts.hits(site, ctx.spec.name)) {
    return 'settlement_keepout';
  }
  const [x, , z] = site.position;
  const ground = measureSiteTerrain(ctx.env, x, z, site.facingDeg, site.footprint);
  const maxRelief = ctx.spec.flatten.elevation !== undefined ? 14 : 9.5;
  return ground.outOfBounds || ground.wet || ground.relief > maxRelief ? 'terrain' : null;
};

const PAD_RANGE = 10;

/** Cardinal sites have axis-aligned bounds. Only gaps strictly below ten metres constrain a pad. */
const visitPadNeighbors = (
  ctx: SitePlanCtx,
  site: SiteBox,
  accept: (pad: number, maxDh: number) => boolean,
): boolean => {
  const bounds = placementBounds(site);
  return ctx.local.some(growPlacementBox(site, PAD_RANGE), (p, other) => {
    const gap =
      Math.max(0, bounds.minX - other.maxX, other.minX - bounds.maxX) +
      Math.max(0, bounds.minZ - other.maxZ, other.minZ - bounds.maxZ);
    return gap < PAD_RANGE && accept(p.padElevation, Math.floor(gap / ctx.env.cellSize));
  });
};

export const clampPadYToStreetAndNeighbors = (
  ctx: SitePlanCtx,
  site: SiteBox,
  rawY: number,
): number => {
  const { env } = ctx;
  const st = ctx.nearestStreet(site.doorThreshold);
  const stDh = Math.max(2, Math.floor(st.dist / env.cellSize) - 2);
  let y = Math.max(st.elev - stDh, Math.min(st.elev + stDh, rawY));
  visitPadNeighbors(ctx, site, (pad, maxDh) => {
    y = Math.max(pad - maxDh, Math.min(pad + maxDh, y));
    return false;
  });
  return Math.max(env.seaLevel + 2, y);
};

/** False between neighbours that allow no common level: one of them would lose its floor edge. */
export const isPadLevelWithNeighbors = (ctx: SitePlanCtx, site: SiteBox, padY: number): boolean => {
  return !visitPadNeighbors(ctx, site, (pad, maxDh) => Math.abs(padY - pad) > maxDh);
};

export interface BuildingRequest {
  readonly structure: string;
  readonly building?: BuildingTraits;
  readonly alias: string;
  readonly footprint: readonly [number, number];
  readonly at?: Xz;
  readonly offset?: readonly [number, number, number];
  readonly facingDeg?: number;
  readonly span: SourceSpan;
  readonly structureRef?: WorldStructureRef;
  readonly towerStack?: ResolvedTowerStack;
}

const buildingRequest = (
  b: WorldSettlementSpec['buildings'][number],
  structures: WorldStructureCatalog,
  file: string,
): BuildingRequest => {
  const ref =
    structures.get(b.structure) ??
    failWorldImport(file, b.span, 'resolved structure import', b.structure, [...structures.keys()]);
  return {
    structure: ref.id,
    ...(ref.building ? { building: ref.building } : {}),
    alias: b.alias,
    footprint: [ref.size[0], ref.size[2]],
    ...(b.at ? { at: b.at } : {}),
    ...(b.offset ? { offset: b.offset } : {}),
    ...(b.facingDeg !== undefined ? { facingDeg: b.facingDeg } : {}),
    span: b.span,
    structureRef: ref,
    ...(b.tower ? { towerStack: resolveTowerStack(b.tower, ref, structures, file) } : {}),
  };
};

export const collectRequests = (
  spec: WorldSettlementSpec,
  structures: WorldStructureCatalog,
  file: string,
): {
  readonly explicit: readonly BuildingRequest[];
  readonly auto: readonly BuildingRequest[];
} => {
  const explicit: BuildingRequest[] = [];
  const auto: BuildingRequest[] = [];
  for (const b of spec.buildings) {
    const req = buildingRequest(b, structures, file);
    if (req.at || req.offset) explicit.push(req);
    else auto.push(req);
  }
  return { explicit, auto };
};
const STREET_TREE_BIN_SPAN_M = 16;

const streetCrownPadReach = (): number => TREE_SCALE_TIERS.street.maxSpreadM * 0.5 + PROP_GAP_M;

/** Any resolved tree or world prop placement (village prop, authored POI, or scatter). */
export interface StreetTreeObstacle {
  readonly asset: string;
  readonly position: readonly [number, number, number];
  readonly facingDeg?: number;
  readonly scale?: number;
  readonly stretchX?: number;
  readonly kind?: string;
}

/** True when `asset` resolves to a street-tier catalog tree species. */
export const isStreetTreeAsset = (growth: Growth, asset: string): boolean => {
  const id = resolveTreeAsset(growth, asset);
  return id !== null && growth.species[id]!.tier === streetZone;
};

/** Street-tier tree crown envelope (`4m x 4m`) centred on its snapped voxel column. */
export const streetCrownBox = (at: Xz): PlacementBox => ({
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

const unorientedPropWidth = (half: readonly [number, number], scale: number): number =>
  Math.max(half[0], half[1]) * 2 * scale;

const fixtureShape = (
  obs: StreetTreeObstacle,
  spec: FixtureCatalog[string],
): Extract<StreetObstacleShape, { kind: 'fixture' }> => {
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
  return {
    kind: 'fixture',
    box,
    blocksCrown: blocksStreetCrown(spec, scale),
    ground: !spec.hangs && !spec.underfoot,
  };
};

export const streetObstacleShape = (
  obs: StreetTreeObstacle,
  fixtures: FixtureCatalog,
  growth: Growth,
): StreetObstacleShape | null => {
  const id = resolveTreeAsset(growth, obs.asset);
  if (id !== null) {
    const species = growth.species[id]!;
    const at = [obs.position[0], obs.position[2]] as const;
    if (species.tier !== streetZone) {
      return { kind: 'tree', species, at, radius: species.maxSpreadM / 2 };
    }
    return {
      kind: 'crownPit',
      species,
      at,
      crown: streetCrownBox(at),
      pit: streetPitBox(at),
    };
  }
  const spec = fixtureSpecOf(fixtures, obs.asset);
  return spec ? fixtureShape(obs, spec) : null;
};

type TreeObstacle = Exclude<StreetObstacleShape, { kind: 'fixture' }>;

/** Street pairs have square crowns. Other pairs clear the sum of their radii. */
const crownsOverlap = (at: Xz, crown: PlacementBox | number, other: TreeObstacle): boolean => {
  if (typeof crown !== 'number' && other.kind === 'crownPit')
    return placementsOverlap(crown, other.crown);
  const radius = typeof crown === 'number' ? crown : crown.footprint[0] / 2;
  return (
    Math.hypot(at[0] - other.at[0], at[1] - other.at[1]) < radius + other.species.maxSpreadM / 2
  );
};

export const obstacleStreetViolation = (
  at: Xz,
  crown: PlacementBox,
  paddedCrown: PlacementBox,
  paddedPit: PlacementBox,
  shape: StreetObstacleShape | null,
): 'neighbouring tree crown' | 'lamp head' | 'ground prop' | null => {
  if (!shape) return null;
  if (shape.kind !== 'fixture')
    return crownsOverlap(at, crown, shape) ? 'neighbouring tree crown' : null;
  if (shape.blocksCrown && placementsOverlap(paddedCrown, shape.box)) return 'lamp head';
  if (shape.ground && placementsOverlap(paddedPit, shape.box)) return 'ground prop';
  return null;
};

/** Clearance violation between a street tree at `rawAt` and another tree or prop, or `null`. */
const streetTreeObstacleViolation = (
  rawAt: Xz,
  shape: StreetObstacleShape | null,
): 'neighbouring tree crown' | 'lamp head' | 'ground prop' | null => {
  const at = rawAt;
  const crown = streetCrownBox(at);
  return obstacleStreetViolation(
    at,
    crown,
    growPlacementBox(crown, PROP_GAP_M),
    growPlacementBox(streetPitBox(at), PROP_GAP_M),
    shape,
  );
};

/** Reciprocal clearance for an obstacle authored or placed after street trees. */
export const firstStreetTreeObstacleViolation = (
  streetTrees: readonly Xz[],
  obstacle: StreetTreeObstacle,
  fixtures: FixtureCatalog,
  growth: Growth,
): ReturnType<typeof streetTreeObstacleViolation> => {
  const shape = streetObstacleShape(obstacle, fixtures, growth);
  if (!shape) return null;
  for (const at of streetTrees) {
    const violation = streetTreeObstacleViolation(at, shape);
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
  shape: StreetObstacleShape,
): { readonly at: Xz; readonly ownReach: number; readonly treeReach: number } => {
  if (shape.kind === 'fixture') {
    const { position, footprint } = shape.box;
    const ownReach = Math.hypot(...footprint) / 2;
    return {
      at: [position[0], position[2]],
      ownReach,
      treeReach: ownReach + streetCrownPadReach(),
    };
  }
  const halfSpread = TREE_SCALE_TIERS.street.maxSpreadM / 2;
  const ownReach = shape.kind === 'tree' ? shape.radius : halfSpread;
  return { at: shape.at, ownReach, treeReach: ownReach + halfSpread };
};

type ObstacleEntry = { readonly shape: StreetObstacleShape; readonly id?: number };

const addObstacle = (
  bins: WorldReachTieredBins<ObstacleEntry>,
  shape: StreetObstacleShape,
  id?: number,
) => {
  const q = streetObstacleQuery(shape);
  bins.add(...q.at, q.ownReach, id === undefined ? { shape } : { shape, id });
};

/** Preserve source order across reach tiers even when a larger fixture is visited last. */
export const indexPoiObstacles = (
  pois: readonly StreetTreeObstacle[],
  fixtures: FixtureCatalog,
  growth: Growth,
) => {
  const bins = new WorldReachTieredBins<ObstacleEntry>(STREET_TREE_BIN_SPAN_M);
  for (const [id, poi] of pois.entries()) {
    const shape = streetObstacleShape(poi, fixtures, growth);
    if (shape) addObstacle(bins, shape, id);
  }
  return (at: Xz, excludeId?: number): ReturnType<typeof streetTreeObstacleViolation> => {
    let first = Infinity;
    let violation: ReturnType<typeof streetTreeObstacleViolation> = null;
    bins.someNear(...at, streetCrownPadReach(), ({ id, shape }) => {
      if (id === undefined || id === excludeId || id >= first) return false;
      const hit = streetTreeObstacleViolation(at, shape);
      if (hit) {
        first = id;
        violation = hit;
      }
      return first === 0;
    });
    return violation;
  };
};

export const createStreetTreePointBins = (fixtures: FixtureCatalog, growth: Growth) => {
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
      const shape = streetObstacleShape(candidate, fixtures, growth);
      if (!shape) return false;
      const q = streetObstacleQuery(shape);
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
          streetTreeObstacleViolation(entry.at, shape) !== null,
      );
    },
  };
};

export interface StreetTreeObstacleIndex {
  readonly add: (obs: StreetTreeObstacle, id?: number) => void;
  readonly hits: (candidate: StreetTreeObstacle, excludeId?: number) => boolean;
}

/** Shared spatial index for reciprocal inter-scatter street-tree crown and prop clearance. */
export const createStreetTreeObstacleIndex = (
  fixtures: FixtureCatalog,
  growth: Growth,
): StreetTreeObstacleIndex => {
  const streetTrees = createStreetTreePointBins(fixtures, growth);
  const obstacles = new WorldReachTieredBins<ObstacleEntry>(STREET_TREE_BIN_SPAN_M);
  return {
    add: (obs, id) => {
      const shape = streetObstacleShape(obs, fixtures, growth);
      if (!shape) return;
      if (shape.kind === 'crownPit') streetTrees.add(shape.at, id);
      addObstacle(obstacles, shape, id);
    },
    hits: (candidate, excludeId) => {
      if (isStreetTreeAsset(growth, candidate.asset)) {
        const at = [candidate.position[0], candidate.position[2]] as const;
        return obstacles.someNear(
          at[0],
          at[1],
          streetCrownPadReach(),
          (entry) =>
            (excludeId === undefined || entry.id !== excludeId) &&
            streetTreeObstacleViolation(at, entry.shape) !== null,
        );
      }
      return streetTrees.hits(candidate, excludeId);
    },
  };
};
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

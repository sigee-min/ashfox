import { placementCenter } from '../placement';
import { hitsGameplayAnchor } from './reservations';
import type { SourceSpan } from '../../../project/source/contract';
import type { BuildingTraits } from '../../structure/tiles';
import { MAX_WALL_GAP } from '../../../project/structure/roomSchema';
import type { WorldSettlementSpec } from '../../../project/world/contract';
import { failWorldImport } from '../../../project/world/parseSpec';
import type {
  SettlementTheme,
  WorldCompiledParcel,
  WorldCompiledPlacement,
  WorldSiteRejection,
  WorldStructureCatalog,
  WorldStructureRef,
} from '../contract';
import {
  distToPlacementBox,
  placementBounds,
  placementCorners,
  placementsOverlap,
  type PlacementBox,
} from '../footprint';
import {
  doorThresholdOf,
  measureSiteTerrain,
  snapCardinalDeg,
  type GameplayAnchor,
  type PlannedPlacementEntry,
  type StreetEdge,
  type VillageTerrainEnv,
  type Xz,
} from './contract';
import type { DistrictZoning } from './districts';
import type { StreetProbe } from './plazaGrade';
import { WorldBoundsIndex, WorldSpatialBins, type WorldXzBounds } from '../spatialBins';
import { growPlacementBox } from '../siteGeometry';
import { requiredWallGap } from './roles';
import { structureTop, resolveTowerStack, type ResolvedTowerStack } from './towerStack';
import type { PlanningContext } from './planningContext';
import { boxHitsStreet } from './clearance';

export const parcelBox = (
  p: Pick<WorldCompiledParcel, 'center' | 'streetFacingDeg' | 'width' | 'depth'>,
): PlacementBox => ({
  position: [p.center[0], 0, p.center[1]],
  facingDeg: p.streetFacingDeg,
  footprint: [p.width, p.depth],
});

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

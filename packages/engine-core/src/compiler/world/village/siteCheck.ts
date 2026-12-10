import type { SourceSpan } from '../../../project/source/contract';
import type { StructureRole } from '../../../project/structure/contract';
import type { WorldSettlementSpec } from '../../../project/world/contract';
import { failWorldImport } from '../../../project/world/parseSpec';
import type {
  CivilRegime,
  WorldCompiledParcel,
  WorldCompiledPlacement,
  WorldSiteRejection,
  WorldStructureCatalog,
  WorldPlacementStackLevel,
  WorldStructureRef,
} from '../contract';
import {
  alignPlacementCenter,
  distSegmentToPlacementBox,
  distToPlacementBox,
  isPointInPlacement,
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
import type { StreetLevel } from './plazaGrade';
import { requiredWallGap } from './roles';
import { resolveTowerStack } from './towerStack';

/** Authored road/bridge clearance segment to keep auto-placed buildings off roadways. */
export interface RoadCorridorSeg {
  readonly a: Xz;
  readonly b: Xz;
  readonly halfClear: number;
  /** The settlement's own road: houses meet it at the gate avenue, fields keep clear of it. */
  readonly isOwn: boolean;
}

interface SettlementKeepout {
  readonly at: Xz;
  readonly radius: number;
}

/** Everything a site decision reads, shared by authored, infill and farm placement. */
export interface SitePlanCtx {
  readonly spec: WorldSettlementSpec;
  readonly env: VillageTerrainEnv;
  readonly regime: CivilRegime;
  readonly zoning: DistrictZoning;
  readonly plazaCenter: Xz;
  readonly plazaRadius: number;
  readonly plazaElevation: number;
  /** Level the finished ground will have at a spot before any building stands on it. */
  readonly gradeAt: (at: Xz) => number;
  readonly streetLevelsOf: (edge: StreetEdge) => readonly StreetLevel[];
  readonly edges: readonly StreetEdge[];
  readonly entries: PlannedPlacementEntry[];
  readonly parcels: WorldCompiledParcel[];
  readonly prior: readonly WorldCompiledPlacement[];
  readonly keepouts: readonly SettlementKeepout[];
  readonly corridors: readonly RoadCorridorSeg[];
  readonly anchors: readonly GameplayAnchor[];
}

export interface SiteBox extends PlacementBox {
  readonly facingDeg: 0 | 90 | 180 | 270;
  readonly role?: StructureRole;
}

const segmentHitsBox = (box: PlacementBox, a: Xz, b: Xz, gap: number): boolean => {
  const steps = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 1.5));
  for (let s = 0; s <= steps; s += 1) {
    const t = s / steps;
    const [x, z] = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    if (isPointInPlacement(box, x, z, gap)) return true;
  }
  return false;
};

export const boxHitsStreet = (
  box: PlacementBox,
  edges: readonly StreetEdge[],
  extra = 0.15,
): boolean => {
  return edges.some((edge) => {
    const gap = edge.width * 0.5 + extra;
    const clearanceBox: PlacementBox = {
      ...box,
      footprint: [box.footprint[0] + 2 * gap, box.footprint[1] + 2 * gap],
    };
    const { minX, maxX, minZ, maxZ } = placementBounds(clearanceBox);
    return edge.points.some((b, i) => {
      const a = edge.points[i - 1] ?? b;
      return (
        Math.max(a[0], b[0]) >= minX &&
        Math.min(a[0], b[0]) <= maxX &&
        Math.max(a[1], b[1]) >= minZ &&
        Math.min(a[1], b[1]) <= maxZ &&
        distSegmentToPlacementBox(clearanceBox, a, b) === 0
      );
    });
  });
};

export const boxHitsCorridor = (
  box: PlacementBox,
  corridors: readonly RoadCorridorSeg[],
): boolean => corridors.some((c) => segmentHitsBox(box, c.a, c.b, c.halfClear));

export const parcelBox = (
  p: Pick<WorldCompiledParcel, 'center' | 'streetFacingDeg' | 'width' | 'depth'>,
): PlacementBox => ({
  position: [p.center[0], 0, p.center[1]],
  facingDeg: p.streetFacingDeg,
  footprint: [p.width, p.depth],
});

/** Aligned footprint box a building would occupy at `(cx, cz)`. */
export const siteBoxAt = (
  env: VillageTerrainEnv,
  cx: number,
  cz: number,
  facing: number,
  req: {
    readonly footprint: readonly [number, number];
    readonly role?: StructureRole;
  },
): SiteBox => {
  const facingDeg = snapCardinalDeg(facing);
  const [x, z] = alignPlacementCenter([cx, cz], req.footprint, facingDeg, -env.size / 2);
  return {
    position: [x, 0, z],
    facingDeg,
    footprint: req.footprint,
    ...(req.role ? { role: req.role } : {}),
  };
};

const crowdsNeighbor = (
  site: SiteBox,
  other: WorldCompiledPlacement,
  regime: SitePlanCtx['zoning']['regime'],
): boolean => {
  const gap = requiredWallGap(site, other, regime);
  return placementsOverlap(site, {
    ...other,
    footprint: [other.footprint[0] + gap * 2, other.footprint[1] + gap * 2],
  });
};

const isOutsideRadius = (spec: WorldSettlementSpec, box: PlacementBox): boolean =>
  placementCorners(box).some(
    ([x, z]) => Math.hypot(x - spec.at[0], z - spec.at[1]) > spec.radius + 1e-6,
  );

/**
 * The one clearance test for auto-placed buildings. The authored radius is a hard bound on the
 * whole footprint; `null` means the site is free.
 */
export const siteRejection = (ctx: SitePlanCtx, site: SiteBox): WorldSiteRejection | null => {
  if (isOutsideRadius(ctx.spec, site)) return 'outside_radius';
  const [cx, cz] = ctx.plazaCenter;
  if (distToPlacementBox(site, cx, cz) < ctx.plazaRadius + 1.5) return 'plaza';
  if (
    ctx.entries.some((e) => crowdsNeighbor(site, e.placement, ctx.zoning.regime)) ||
    ctx.prior.some((p) => crowdsNeighbor(site, p, ctx.zoning.regime))
  ) {
    return 'building';
  }
  if (ctx.parcels.some((p) => placementsOverlap(site, parcelBox(p)))) return 'lot';
  if (ctx.anchors.some((a) => distToPlacementBox(site, a.at[0], a.at[1]) < a.radius))
    return 'anchor';
  if (boxHitsStreet(site, ctx.edges)) return 'street';
  if (
    boxHitsCorridor(
      site,
      ctx.corridors.filter((c) => !c.isOwn),
    )
  )
    return 'road_corridor';
  if (ctx.keepouts.some((k) => distToPlacementBox(site, k.at[0], k.at[1]) < k.radius)) {
    return 'settlement_keepout';
  }
  const [x, , z] = site.position;
  const ground = measureSiteTerrain(ctx.env, x, z, site.facingDeg, site.footprint);
  const maxRelief = ctx.spec.flatten.elevation !== undefined ? 14 : 9.5;
  return ground.outOfBounds || ground.wet || ground.relief > maxRelief ? 'terrain' : null;
};

/** The street or plaza nearest a spot, and the level its paving will have there. */
export const nearestStreetElevAndDist = (
  ctx: SitePlanCtx,
  pt: Xz,
): { readonly dist: number; readonly elev: number } => {
  let best = {
    dist: Math.hypot(pt[0] - ctx.plazaCenter[0], pt[1] - ctx.plazaCenter[1]),
    elev: ctx.plazaElevation,
  };
  for (const edge of ctx.edges) {
    for (const { at, y } of ctx.streetLevelsOf(edge)) {
      const dist = Math.hypot(pt[0] - at[0], pt[1] - at[1]);
      if (dist < best.dist) best = { dist, elev: y };
    }
  }
  return { dist: best.dist, elev: Math.round(best.elev) };
};

const footprintExtents = (
  facingDeg: number,
  fp: readonly [number, number],
): readonly [number, number] => {
  const rot = ((Math.round(facingDeg / 90) % 2) + 2) % 2 === 1;
  return rot ? [fp[1], fp[0]] : fp;
};

const clampYToNeighbor = (
  y: number,
  cx: number,
  cz: number,
  rw: number,
  rd: number,
  p: WorldCompiledPlacement,
  cellSize: number,
): number => {
  const [ew, ed] = footprintExtents(p.facingDeg, p.footprint);
  const gap =
    Math.max(0, Math.abs(cx - p.position[0]) - (rw + ew) * 0.5) +
    Math.max(0, Math.abs(cz - p.position[2]) - (rd + ed) * 0.5);
  if (gap >= 10) return y;
  // Party walls share one pad; a step would cut the neighbour's floor.
  const maxDh = Math.floor(gap / cellSize);
  return Math.max(p.padElevation - maxDh, Math.min(p.padElevation + maxDh, y));
};

export const clampPadYToStreetAndNeighbors = (
  ctx: SitePlanCtx,
  site: SiteBox,
  rawY: number,
): number => {
  const { env, entries } = ctx;
  const { facingDeg: facing, footprint: fp } = site;
  const [cx, , cz] = site.position;
  const door = doorThresholdOf([cx, cz], facing, fp, 1.5);
  const st = nearestStreetElevAndDist(ctx, door);
  const stDh = Math.max(2, Math.floor(st.dist / env.cellSize) - 2);
  let y = Math.max(st.elev - stDh, Math.min(st.elev + stDh, rawY));
  const [rw, rd] = footprintExtents(facing, fp);
  for (const e of entries) {
    y = clampYToNeighbor(y, cx, cz, rw, rd, e.placement, env.cellSize);
  }
  return Math.max(env.seaLevel + 2, y);
};

/** False between neighbours that allow no common level: one of them would lose its floor edge. */
export const isPadLevelWithNeighbors = (ctx: SitePlanCtx, site: SiteBox, padY: number): boolean => {
  const [rw, rd] = footprintExtents(site.facingDeg, site.footprint);
  const [cx, , cz] = site.position;
  return ctx.entries.every(
    (e) => clampYToNeighbor(padY, cx, cz, rw, rd, e.placement, ctx.env.cellSize) === padY,
  );
};

export interface BuildingRequest {
  readonly structure: string;
  readonly role?: StructureRole;
  readonly alias: string;
  readonly footprint: readonly [number, number];
  readonly at?: Xz;
  readonly offset?: readonly [number, number, number];
  readonly facingDeg?: number;
  readonly span: SourceSpan;
  readonly structureRef?: WorldStructureRef;
  readonly stack?: readonly WorldPlacementStackLevel[];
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
    ...(ref.role ? { role: ref.role } : {}),
    alias: b.alias,
    footprint: [ref.size[0], ref.size[2]],
    ...(b.at ? { at: b.at } : {}),
    ...(b.offset ? { offset: b.offset } : {}),
    ...(b.facingDeg !== undefined ? { facingDeg: b.facingDeg } : {}),
    span: b.span,
    structureRef: ref,
    ...(b.tower ? { stack: resolveTowerStack(b.tower, ref, structures, file) } : {}),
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

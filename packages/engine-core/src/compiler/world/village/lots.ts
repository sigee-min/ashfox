import { districtRoles } from '../../../../../library/sdk/language/world';
import { hash2d } from '../../../math/noise';
import type { SourceSpan } from '../../../project/source/contract';
import { failWorldBounds, failWorldLayout } from '../../../project/world/parseSpec';
import {
  createSettlementAliasAllocator,
  type SettlementAliasAllocator,
} from '../../../project/world/parseVillage';
import type {
  WorldCompiledFarmPlot,
  WorldCompiledParcel,
  WorldSiteRejection,
  WorldStructureCatalog,
  WorldStructureRef,
  WorldVillagePlacementReport,
} from '../contract';
import { placementCorners, placementsOverlap } from '../footprint';
import { openGroundPoints } from './clearance';
import { parcelBox } from './clearance';
import type { Xz } from './contract';
import {
  assertTowerHeight,
  buildPlacementBasements,
  buildPlacementSubSockets,
  clampAboveNeighborWater,
  DISTRICT_PARCEL_KIND,
  districtAt,
  districtName,
  districtPenalty,
  facingToward,
  gridCellIndex,
  keepsSkyline,
  measureSiteTerrain,
  placementHeight,
  type PlannedPlacementEntry,
  siteProfile,
  type SkylineBuilding,
  snapCardinalDeg,
  standingSkyline,
  type StreetEdge,
} from './contract';
import {
  type BuildingRequest,
  clampPadYToStreetAndNeighbors,
  collectRequests,
  isPadLevelWithNeighbors,
  type SiteBox,
  siteBoxAt,
  type SitePlanCtx,
  siteRejection,
} from './clearance';
import { boxHitsStreet } from './clearance';
import { compareText } from '@ashfox/internal-contracts';

export type PlotPoint = (x: number, z: number) => Xz;

/** Rotate local offsets into world XZ once the plot's axes are known. */
export const plotTransform = (plot: WorldCompiledFarmPlot): PlotPoint => {
  const rad = (plot.facingDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return (x, z) => [plot.center[0] + c * x + s * z, plot.center[1] - s * x + c * z];
};
/** A building site on one side of a street, squared to the nearest cardinal direction. */
interface FrontageStation {
  readonly edge: StreetEdge;
  readonly side: -1 | 1;
  readonly at: Xz;
  readonly tangent: Xz;
  /** Cardinal direction from the street into the lots. */
  readonly inward: Xz;
}

const TANGENT_SPAN = 4;

/** Past this slant a cardinal front would show its corner to the street. */
const MAX_SLANT = 0.7;

const stationAt = (edge: StreetEdge, i: number, side: -1 | 1): FrontageStation | null => {
  const a = edge.points[Math.max(0, i - TANGENT_SPAN)]!;
  const b = edge.points[Math.min(edge.points.length - 1, i + TANGENT_SPAN)]!;
  const [dx, dz] = [b[0] - a[0], b[1] - a[1]];
  const [major, minor] = [
    Math.max(Math.abs(dx), Math.abs(dz)),
    Math.min(Math.abs(dx), Math.abs(dz)),
  ];
  if (major < 1 || minor / major > MAX_SLANT) return null;
  const tangent: Xz = Math.abs(dx) >= Math.abs(dz) ? [Math.sign(dx), 0] : [0, Math.sign(dz)];
  return {
    edge,
    side,
    at: edge.points[i]!,
    tangent,
    inward: [tangent[1] * side, -tangent[0] * side],
  };
};

/** Every usable frontage station along one side of a street, in walking order. */
const frontageStations = (edge: StreetEdge, side: -1 | 1): readonly FrontageStation[] =>
  edge.points.flatMap((_, i) => {
    const st = stationAt(edge, i, side);
    return st ? [st] : [];
  });

const facingOf = (inward: Xz): number =>
  ((Math.atan2(-inward[0], -inward[1]) * 180) / Math.PI + 360) % 360;

/** Front walls step back this far at most to clear a bend before the site is refused. */
const FRONT_JOGS = [0, 1, 2, 3] as const;

/** Squares a building up to a street station at its declared setback. */
const siteOnFrontage = (
  ctx: SitePlanCtx,
  st: FrontageStation,
  req: BuildingRequest,
  jog: number,
): SiteBox => {
  const off =
    st.edge.width * 0.5 +
    1 +
    siteProfile(req.building, ctx.zoning.theme).setback_m +
    jog +
    req.footprint[1] * 0.5;
  return siteBoxAt(
    ctx.env,
    st.at[0] + st.inward[0] * off,
    st.at[1] + st.inward[1] * off,
    req.facingDeg ?? facingOf(st.inward),
    req,
  );
};

/** Lot outline in the building's frame: side yards, back yard, and a one-metre forecourt. */
const lotShape = (site: SiteBox, sideM: number, backM: number) => {
  const rad = (site.facingDeg * Math.PI) / 180;
  const [fx, fz] = [Math.round(Math.sin(rad)), Math.round(Math.cos(rad))];
  const front = 1;
  const shift = (front - backM) * 0.5;
  return {
    center: [site.position[0] + fx * shift, site.position[2] + fz * shift] as Xz,
    streetFacingDeg: site.facingDeg,
    width: site.footprint[0] + sideM * 2,
    depth: site.footprint[1] + backM + front,
  };
};

type LotShape = ReturnType<typeof lotShape>;

/** Largest yard the neighbours and streets leave room for; the footprint alone always fits. */
const fitLotShape = (ctx: SitePlanCtx, site: SiteBox): LotShape => {
  const prof = siteProfile(site.building, ctx.zoning.theme);
  const isFree = (shape: LotShape): boolean => {
    const box = parcelBox(shape);
    return !ctx.local.hitsParcel(box) && !boxHitsStreet(box, ctx.edges, 0);
  };
  for (const sideM of [prof.side_yard_m, Math.min(1, prof.side_yard_m), 0]) {
    for (const backM of [prof.back_yard_m, 3, 2, 1, 0]) {
      if (backM > prof.back_yard_m) continue;
      const shape = lotShape(site, sideM, backM);
      if (isFree(shape)) return shape;
    }
  }
  return {
    center: [site.position[0], site.position[2]],
    streetFacingDeg: site.facingDeg,
    width: site.footprint[0],
    depth: site.footprint[1],
  };
};

const lotElevation = (
  ctx: SitePlanCtx,
  shape: LotShape,
  front: Xz,
  district: WorldCompiledParcel['districtRole'],
): number => {
  const [cx, cz] = shape.center;
  const idx = gridCellIndex(ctx.env, cx, cz);
  const explicit = ctx.spec.flatten.elevation;
  if (explicit !== undefined) {
    return clampAboveNeighborWater(ctx.env, idx, Math.round(explicit));
  }
  const ground = measureSiteTerrain(ctx.env, cx, cz, shape.streetFacingDeg, [
    shape.width,
    shape.depth,
  ]);
  const rise = Math.round(ground.meanH) - ctx.plazaElevation;
  if (ctx.theme?.features.terraces) {
    const step =
      district === districtRoles.high
        ? 8
        : district === districtRoles.plaza
          ? 4
          : Math.max(0, Math.min(4, rise));
    return clampAboveNeighborWater(ctx.env, idx, ctx.plazaElevation + step);
  }
  const frontElev = ctx.nearestStreet(front).elev;
  const tilted = Math.max(
    frontElev - 2,
    Math.min(frontElev + 2, Math.round(Math.max(ctx.env.seaLevel + 2, ctx.gradeAt(shape.center)))),
  );
  const distPlaza = Math.hypot(cx - ctx.plazaCenter[0], cz - ctx.plazaCenter[1]);
  const maxDelta = Math.max(1, Math.round(distPlaza * ctx.theme.grade));
  const bounded = Math.max(
    ctx.plazaElevation - maxDelta,
    Math.min(ctx.plazaElevation + maxDelta, tilted),
  );
  return clampAboveNeighborWater(ctx.env, idx, Math.max(ctx.env.seaLevel + 2, bounded));
};

/** Cuts the lot for one chosen building: its footprint plus the yards its site reserves. */
const cutLot = (
  ctx: SitePlanCtx,
  site: SiteBox,
  id: string,
  street: Pick<StreetEdge, 'id' | 'rank'>,
  occupiedBy?: string,
): WorldCompiledParcel => {
  const shape = fitLotShape(ctx, site);
  const boundary = placementCorners(parcelBox(shape));
  const frontageEdge = [boundary[3]!, boundary[2]!] as const;
  const front: Xz = [
    (frontageEdge[0][0] + frontageEdge[1][0]) * 0.5,
    (frontageEdge[0][1] + frontageEdge[1][1]) * 0.5,
  ];
  const districtRole = districtAt(ctx.zoning, shape.center, street.rank);
  return {
    ...shape,
    id,
    streetId: street.id,
    boundary,
    frontageEdge,
    elevation: lotElevation(ctx, shape, front, districtRole),
    districtRole,
    districtName: ctx.zoning.select?.(site.position)?.id ?? districtName(ctx.zoning, districtRole),
    parcelKind: DISTRICT_PARCEL_KIND[districtRole],
    ...(occupiedBy ? { occupiedBy } : {}),
  };
};
const makePlacementEntry = (
  settlementName: string,
  req: BuildingRequest,
  site: SiteBox,
  padElevation: number,
  parcelId?: string,
): PlannedPlacementEntry => {
  const {
    position: [x, , z],
    facingDeg,
  } = site;
  const padY = Math.round(padElevation);
  const placementY = padY + (req.offset?.[1] ?? 0);
  if (req.towerStack) {
    assertTowerHeight(placementY, req.towerStack.totalHeight, req.span, req.towerStack.file);
  }
  const frame = {
    position: [x, placementY, z] as const,
    facingDeg,
  };
  const subVols = buildPlacementBasements(req.alias, req.footprint, req.structureRef, frame, padY);
  const subSocks = buildPlacementSubSockets(req.alias, req.structureRef, frame);
  const door = site.doorThreshold;
  return {
    placement: {
      settlement: settlementName,
      structure: req.structure,
      ...(req.building ? { building: req.building } : {}),
      alias: req.alias,
      ...frame,
      footprint: req.footprint,
      padElevation: padY,
      maxClearanceDelta: 0,
      doorThreshold: door,
      ...(parcelId ? { parcelId } : {}),
      ...(subVols.length > 0 ? { subterraneanVolumes: subVols } : {}),
      ...(subSocks.length > 0 ? { subterraneanSockets: subSocks } : {}),
      ...(req.towerStack
        ? { stack: { levels: req.towerStack.levels, frame: req.towerStack.frame } }
        : {}),
    },
    doorThreshold: door,
    ...(req.structureRef ? { structureRef: req.structureRef } : {}),
    span: req.span,
    ...(parcelId ? { parcelId } : {}),
  };
};

/** The pad a building would settle on: its lot's level, eased to the street and neighbours. */
const settledPadY = (
  ctx: SitePlanCtx,
  site: SiteBox,
  lot: Pick<WorldCompiledParcel, 'elevation'>,
): number => {
  const explicit = ctx.spec.flatten.elevation;
  if (explicit !== undefined) return Math.round(explicit);
  return clampPadYToStreetAndNeighbors(ctx, site, Math.round(lot.elevation));
};

/** Cuts a lot for a cleared site and stands the building on it. */
const settleOnLot = (
  ctx: SitePlanCtx,
  req: BuildingRequest,
  site: SiteBox,
  street: Pick<StreetEdge, 'id' | 'rank'>,
): PlannedPlacementEntry => {
  const lot = cutLot(ctx, site, req.alias, street, req.alias);
  const entry = makePlacementEntry(ctx.spec.name, req, site, settledPadY(ctx, site, lot), lot.id);
  ctx.local.addParcel(lot);
  ctx.local.addEntry(entry);
  return entry;
};

interface SiteCandidate {
  readonly site: SiteBox;
  readonly street: Pick<StreetEdge, 'id' | 'rank'>;
}

interface ScoredSiteCandidate extends SiteCandidate {
  readonly score: number;
}

const PLAZA_STREET = { id: 'plaza', rank: 'avenue' } as const;

const OPEN_GROUND = { id: 'green', rank: 'secondary' } as const;

const CARDINALS: readonly Xz[] = [
  [0, 1],
  [1, 0],
  [0, -1],
  [-1, 0],
];

const facesRequest = (req: BuildingRequest, inward: Xz): boolean =>
  req.facingDeg === undefined ||
  snapCardinalDeg(req.facingDeg) === snapCardinalDeg(facingOf(inward));

/** Sites around the plaza rim with the front door looking onto it. */
const plazaCandidates = (ctx: SitePlanCtx, req: BuildingRequest): ScoredSiteCandidate[] => {
  if (siteProfile(req.building, ctx.zoning.theme).plaza_rank === undefined) return [];
  const off = ctx.plazaRadius + 2 + req.footprint[1] * 0.5;
  return CARDINALS.filter((inward) => facesRequest(req, inward)).flatMap((inward) => {
    const tangent: Xz = [inward[1], -inward[0]];
    const out: ScoredSiteCandidate[] = [];
    for (let lat = -16; lat <= 16; lat += 1) {
      const site = siteBoxAt(
        ctx.env,
        ctx.plazaCenter[0] + inward[0] * off + tangent[0] * lat,
        ctx.plazaCenter[1] + inward[1] * off + tangent[1] * lat,
        facingOf(inward),
        req,
      );
      out.push({
        site,
        street: PLAZA_STREET,
        score: Math.abs(lat) * 0.1 - 100,
      });
    }
    return out;
  });
};

const frontageCandidates = (ctx: SitePlanCtx, req: BuildingRequest): ScoredSiteCandidate[] =>
  ctx.edges.flatMap((edge) =>
    ([-1, 1] as const).flatMap((side) =>
      frontageStations(edge, side)
        .filter((st) => facesRequest(req, st.inward))
        .flatMap((st) =>
          FRONT_JOGS.map((jog) => {
            const site = siteOnFrontage(ctx, st, req, jog);
            const at: Xz = [site.position[0], site.position[2]];
            const dist = Math.hypot(at[0] - ctx.plazaCenter[0], at[1] - ctx.plazaCenter[1]);
            const penalty = districtPenalty(
              req.building,
              districtAt(ctx.zoning, at, edge.rank),
              ctx.zoning.theme,
            );
            return {
              site,
              street: edge,
              score: penalty * 8 + dist * 0.1 + jog,
            };
          }),
        ),
    ),
  );

/** Open ground anywhere inside the radius, for a building no street front has room for. */
function* openGroundCandidates(ctx: SitePlanCtx, req: BuildingRequest): Generator<SiteCandidate> {
  for (const at of openGroundPoints(ctx.spec.at, ctx.spec.radius, ctx.plazaCenter, ctx.env.size)) {
    const facing = req.facingDeg ?? facingToward(at, ctx.plazaCenter);
    yield { site: siteBoxAt(ctx.env, at[0], at[1], facing, req), street: OPEN_GROUND };
  }
}

function* rankedCandidates(ctx: SitePlanCtx, req: BuildingRequest): Generator<SiteCandidate> {
  yield* plazaCandidates(ctx, req).sort((a, b) => a.score - b.score);
  yield* frontageCandidates(ctx, req).sort((a, b) => a.score - b.score);
  yield* openGroundCandidates(ctx, req);
}

const describeRejections = (tally: ReadonlyMap<WorldSiteRejection, number>): string =>
  [...tally]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([reason, n]) => `${reason} x${n}`)
    .join(', ');

/** An auto-placed building no site in the radius could take, with why each site was refused. */
export interface UnplacedRequest {
  readonly req: BuildingRequest;
  readonly tally: ReadonlyMap<WorldSiteRejection, number>;
}

const placeAutoRequest = (ctx: SitePlanCtx, req: BuildingRequest): UnplacedRequest | null => {
  const tally = new Map<WorldSiteRejection, number>();
  for (const cand of rankedCandidates(ctx, req)) {
    const why = siteRejection(ctx, cand.site);
    if (why === null) {
      settleOnLot(ctx, req, cand.site, cand.street);
      return null;
    }
    tally.set(why, (tally.get(why) ?? 0) + 1);
  }
  return { req, tally };
};

export const failUnplaced = (
  spec: SitePlanCtx['spec'],
  { req, tally }: UnplacedRequest,
  file: string,
): never =>
  failWorldLayout(
    file,
    req.span,
    `room for ${req.alias} (${req.footprint[0]}x${req.footprint[1]}) inside the ${spec.radius}m radius of ${spec.name}; enlarge radius, drop a building, or author at/offset`,
    `no free site: ${describeRejections(tally)}`,
  );

/** Nearest dry stand-in for an authored position the river claimed. */
const relocateFromWater = (
  ctx: SitePlanCtx,
  req: BuildingRequest,
  orig: Xz,
  file: string,
): SiteBox => {
  for (let rad = 1; rad <= 45; rad += 1) {
    for (let a = 0; a < 24; a += 1) {
      const ang = (a / 24) * Math.PI * 2;
      const at: Xz = [
        Math.round(orig[0] + Math.cos(ang) * rad),
        Math.round(orig[1] + Math.sin(ang) * rad),
      ];
      const facing = req.facingDeg ?? facingToward(at, ctx.plazaCenter);
      const site = siteBoxAt(ctx.env, at[0], at[1], facing, req);
      const why = siteRejection({ ...ctx, spec: { ...ctx.spec, radius: Infinity } }, site);
      if (why === null) return site;
    }
  }
  return failWorldLayout(
    file,
    req.span,
    `building ${req.alias} on dry ground`,
    `(${orig[0]}, ${orig[1]})`,
  );
};

const placeAuthoredRequest = (ctx: SitePlanCtx, req: BuildingRequest, file: string): void => {
  const { spec, env } = ctx;
  const cx = req.at?.[0] ?? spec.at[0] + (req.offset?.[0] ?? 0);
  const cz = req.at?.[1] ?? spec.at[1] + (req.offset?.[2] ?? 0);
  const facing = req.facingDeg ?? facingToward([cx, cz], ctx.plazaCenter);
  const authoredSite = siteBoxAt(env, cx, cz, facing, req);
  if (
    Math.abs(authoredSite.position[0] - cx) > 1e-8 ||
    Math.abs(authoredSite.position[2] - cz) > 1e-8 ||
    !Number.isInteger(req.offset?.[1] ?? 0) ||
    (req.facingDeg !== undefined && req.facingDeg % 90 !== 0)
  ) {
    failWorldLayout(
      file,
      req.span,
      'an aligned building frame',
      req.alias + ' off-grid cell at (' + cx + ', ' + cz + ')',
    );
  }
  const ground = measureSiteTerrain(
    env,
    authoredSite.position[0],
    authoredSite.position[2],
    authoredSite.facingDeg,
    authoredSite.footprint,
  );
  if (ground.outOfBounds) {
    failWorldBounds(
      file,
      req.span,
      `place ${req.alias} footprint inside the ${env.size}m terrain square`,
      `(${cx}, ${cz})`,
    );
  }
  const site = ground.wet ? relocateFromWater(ctx, req, [cx, cz], file) : authoredSite;
  const [x, , z] = site.position;
  const meanH = ground.wet
    ? measureSiteTerrain(env, x, z, site.facingDeg, req.footprint).meanH
    : ground.meanH;
  ctx.local.addEntry(
    makePlacementEntry(
      spec.name,
      req,
      site,
      spec.flatten.elevation ?? Math.max(env.seaLevel + 2, meanH),
    ),
  );
};

/** When side lanes open: before the compact houses, before every house, or once all stand. */
export const LANE_STAGES = ['compact_houses', 'all_houses', 'last'] as const;

export type LaneStage = (typeof LANE_STAGES)[number];

const COMPACT_HOUSE_M = 10;

const waitsForLanes = (req: BuildingRequest, stage: LaneStage): boolean =>
  stage !== 'last' &&
  siteProfile(req.building).infill &&
  (stage === 'all_houses' || Math.max(...req.footprint) <= COMPACT_HOUSE_M);

const assertUniqueAuthoredAliases = (requests: readonly BuildingRequest[], file: string): void => {
  const aliases = createSettlementAliasAllocator();
  for (const req of requests) {
    if (!aliases.reserve(req.alias)) {
      failWorldLayout(file, req.span, 'unique building alias', req.alias);
    }
  }
};

/** Builds the settlement-local alias allocator seeded with every authored alias and parcel ID. */
const seedSettlementAliasAllocator = (ctx: SitePlanCtx): SettlementAliasAllocator =>
  createSettlementAliasAllocator([
    ...ctx.spec.buildings.map((b) => b.alias),
    ...ctx.local.entries.map((e) => e.placement.alias),
    ...ctx.local.parcels.map((p) => p.id),
  ]);

/**
 * Places authored positions, then landmarks on the plaza and main streets. Side lanes thread
 * between what stands at `stage`, and the remaining houses settle along both.
 */
export const placeRequestedBuildings = (
  ctx: SitePlanCtx,
  structures: WorldStructureCatalog,
  file: string,
  stage: LaneStage,
  addSideStreets: () => void,
): UnplacedRequest | null => {
  const { explicit, auto } = collectRequests(ctx.spec, structures, file);
  assertUniqueAuthoredAliases([...explicit, ...auto], file);
  for (const req of explicit) placeAuthoredRequest(ctx, req, file);
  const rank = (r: BuildingRequest) => siteProfile(r.building, ctx.zoning.theme).plaza_rank ?? 9;
  const area = (r: BuildingRequest) => r.footprint[0] * r.footprint[1];
  const sorted = [...auto].sort((a, b) => rank(a) - rank(b) || area(b) - area(a));
  const placeAll = (list: readonly BuildingRequest[]): UnplacedRequest | null => {
    for (const req of list) {
      const unplaced = placeAutoRequest(ctx, req);
      if (unplaced) return unplaced;
    }
    return null;
  };
  const early = placeAll(sorted.filter((r) => !waitsForLanes(r, stage)));
  if (early) return early;
  addSideStreets();
  const late = placeAll(sorted.filter((r) => waitsForLanes(r, stage)));
  if (late) return late;
  const order = new Map([...explicit, ...auto].map((r, i) => [r.alias, i]));
  ctx.local.sortEntries(order);
  return null;
};
const NO_SPAN: SourceSpan = {
  start: { offset: 0, line: 1, column: 1 },
  end: { offset: 0, line: 1, column: 1 },
};

/** Buildings whose site policy lets them repeat; landmarks and undeclared ones never do. */
const collectInfillPool = (structures: WorldStructureCatalog): readonly WorldStructureRef[] => {
  const byId = new Map<string, WorldStructureRef>();
  for (const ref of structures.values()) {
    if (siteProfile(ref.building).infill) byId.set(ref.id, ref);
  }
  return [...byId.values()].sort((a, b) => compareText(a.id, b.id));
};

const PROBE_STREET = { id: 'probe', rank: 'secondary' } as const;

const NEIGHBOR_M = 9;

/** True when the same design already stands next door, behind, or across the street. */
const repeatsNeighbor = (ctx: SitePlanCtx, site: SiteBox, id: string): boolean => {
  const zone = {
    ...site,
    footprint: [site.footprint[0] + NEIGHBOR_M * 2, site.footprint[1] + NEIGHBOR_M * 2] as const,
  };
  return ctx.local.some(zone, (p) => p.structure === id && placementsOverlap(zone, p));
};

interface InfillRun {
  readonly ctx: SitePlanCtx;
  readonly aliases: SettlementAliasAllocator;
  readonly pool: readonly WorldStructureRef[];
  readonly used: Map<string, number>;
  readonly span: SourceSpan;
  readonly structures: Readonly<Record<string, WorldStructureRef>>;
  readonly skyline: SkylineBuilding[];
  readonly vacant: { id: string; reason: WorldSiteRejection }[];
  placed: number;
}

/** Chooses the mix before the ground is cut: zoning first, then the least used, then the seed. */
const rankMix = (run: InfillRun, st: FrontageStation): readonly WorldStructureRef[] => {
  const at: Xz = [st.at[0] + st.inward[0] * 8, st.at[1] + st.inward[1] * 8];
  const district = districtAt(run.ctx.zoning, at, st.edge.rank);
  const score = (ref: WorldStructureRef, i: number): number =>
    districtPenalty(ref.building, district, run.ctx.zoning.theme) * 2 +
    (run.used.get(ref.id) ?? 0) * 0.7 +
    hash2d(at[0], at[1], 103 + i * 17, 'decimeter') * 1.4;
  return run.pool
    .map((ref, i) => ({ ref, score: score(ref, i) }))
    .sort((a, b) => a.score - b.score)
    .map((c) => c.ref);
};

const MAX_INFILL_RELIEF_M = 5;

/** Steepest climb from the plaza that the streets can still step up at one metre a block. */
const MAX_CLIMB = 0.3;

/** On natural ground a house needs a gentle site and a door within a step of the street. */
const isPadReachable = (ctx: SitePlanCtx, site: SiteBox): boolean => {
  if (ctx.spec.flatten.elevation !== undefined) return true;
  const [x, , z] = site.position;
  const ground = measureSiteTerrain(ctx.env, x, z, site.facingDeg, site.footprint);
  if (ground.relief > MAX_INFILL_RELIEF_M) return false;
  const lot = cutLot(ctx, site, 'probe', PROBE_STREET);
  const padY = settledPadY(ctx, site, lot);
  if (!isPadLevelWithNeighbors(ctx, site, padY)) return false;
  const climb = 2 + Math.hypot(x - ctx.plazaCenter[0], z - ctx.plazaCenter[1]) * MAX_CLIMB;
  if (Math.abs(padY - ctx.plazaElevation) > climb) return false;
  const street = ctx.nearestStreet(site.doorThreshold);
  return Math.abs(padY - street.elev) <= Math.max(1, Math.floor(street.dist) - 1);
};

/** A house suits its site when no twin stands by and the skyline still rises to the centre. */
const neighborhoodCandidate = (
  run: InfillRun,
  site: SiteBox,
  ref: WorldStructureRef,
  street: StreetEdge,
): SkylineBuilding | undefined => {
  if (run.pool.length > 1 && repeatsNeighbor(run.ctx, site, ref.id)) return undefined;
  const { districtRole } = cutLot(run.ctx, site, 'probe', street);
  const heightM = placementHeight({ structure: ref.id }, run.structures);
  const next = { districtRole, heightM };
  return keepsSkyline(run.skyline, next) ? next : undefined;
};

/** Reasons that leave a cuttable lot standing empty rather than no lot at all. */
const LEAVES_VACANT: ReadonlySet<WorldSiteRejection> = new Set([
  'road_corridor',
  'settlement_keepout',
]);

const tryCandidate = (
  run: InfillRun,
  st: FrontageStation,
  ref: WorldStructureRef,
): 'placed' | 'vacant' | 'none' => {
  const { ctx } = run;
  const probeReq: BuildingRequest = {
    structure: ref.id,
    ...(ref.building ? { building: ref.building } : {}),
    alias: '',
    footprint: [ref.size[0], ref.size[2]],
    span: run.span,
    structureRef: ref,
  };
  for (const jog of FRONT_JOGS) {
    const site = siteOnFrontage(ctx, st, probeReq, jog);
    const why = siteRejection(ctx, site);
    if (why === 'street') continue;
    if (why === null) {
      if (!isPadReachable(ctx, site)) return 'none';
      const next = neighborhoodCandidate(run, site, ref, st.edge);
      if (!next) return 'none';
      const alias = run.aliases.allocateIndexed('lot');
      settleOnLot(ctx, { ...probeReq, alias }, site, st.edge);
      run.used.set(ref.id, (run.used.get(ref.id) ?? 0) + 1);
      run.skyline.push(next);
      run.placed += 1;
      return 'placed';
    }
    if (!LEAVES_VACANT.has(why)) return 'none';
    const vacantId = run.aliases.allocateIndexed('vacant');
    ctx.local.addParcel(cutLot(ctx, site, vacantId, st.edge));
    run.vacant.push({ id: vacantId, reason: why });
    return 'vacant';
  }
  return 'none';
};

const fillStreetSide = (run: InfillRun, edge: StreetEdge, side: -1 | 1, limit: number): void => {
  const gapM = run.ctx.theme.scale[run.ctx.zoning.tier].gap;
  let resume = 0;
  frontageStations(edge, side).forEach((st, i) => {
    if (i < resume || run.placed >= limit) return;
    for (const ref of rankMix(run, st)) {
      const outcome = tryCandidate(run, st, ref);
      if (outcome === 'none') continue;
      resume = i + Math.floor(ref.size[0] * 0.5) + gapM + 1;
      return;
    }
  });
};

const RANK_ORDER: readonly StreetEdge['rank'][] = ['avenue', 'ring', 'secondary'];

/**
 * Walks every street side and houses it from the catalog: the building is picked first and its
 * lot is cut to that footprint and yard, so no lot is ever the wrong size for the mix.
 */
export const infillStreetFronts = (
  ctx: SitePlanCtx,
  structures: WorldStructureCatalog,
): Pick<WorldVillagePlacementReport, 'infillCandidates' | 'vacantLots'> => {
  const pool = collectInfillPool(structures);
  const byId = Object.fromEntries([...structures.values()].map((ref) => [ref.id, ref]));
  const run: InfillRun = {
    ctx,
    aliases: seedSettlementAliasAllocator(ctx),
    pool,
    used: new Map(),
    structures: byId,
    skyline: standingSkyline(
      ctx.local.entries.map((e) => e.placement),
      ctx.local.parcels,
      byId,
    ),
    span: ctx.spec.buildings[0]?.span ?? NO_SPAN,
    vacant: [],
    placed: 0,
  };
  for (const e of ctx.local.entries) {
    run.used.set(e.placement.structure, (run.used.get(e.placement.structure) ?? 0) + 1);
  }
  const order = (e: StreetEdge) => (RANK_ORDER.indexOf(e.rank) + 4) % 4;
  const streets = [...ctx.edges].sort((a, b) => order(a) - order(b) || compareText(a.id, b.id));
  const limit = pool.length > 0 ? ctx.theme.scale[ctx.zoning.tier].infill : 0;
  for (const edge of streets) {
    for (const side of [-1, 1] as const) fillStreetSide(run, edge, side, limit);
  }
  return { infillCandidates: pool.length, vacantLots: run.vacant };
};

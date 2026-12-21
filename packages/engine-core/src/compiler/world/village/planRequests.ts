import type {
  WorldCompiledParcel,
  WorldPlacementBasement,
  WorldPlacementFrame,
  WorldSiteRejection,
  WorldStructureCatalog,
  WorldStructureRef,
  WorldSubterraneanSocket,
} from '../contract';
import { placementWorldDirection, placementWorldPoint } from '../footprint';
import { failWorldBounds, failWorldLayout } from '../../../project/world/parseSpec';
import {
  createSettlementAliasAllocator,
  type SettlementAliasAllocator,
} from '../../../project/world/parseVillage';
import {
  facingToward,
  measureSiteTerrain,
  type PlannedPlacementEntry,
  type StreetEdge,
  type Xz,
} from './contract';
import {
  FRONT_JOGS,
  angleDiffDeg,
  cutLot,
  facingOf,
  frontageStations,
  partitionSettlementCorridors,
  siteOnFrontage,
} from './parcels';
import { checkSiteInParcel, fitPoseInParcel } from '../parcelSplit';
import { resolveSettlementRecipe } from '../settlementThemes';
import { siteProfile, districtPenalty } from './roles';
import { districtAt } from './districts';
import { openGroundPoints } from './groundSearch';
import {
  clampPadYToStreetAndNeighbors,
  collectRequests,
  siteBoxAt,
  siteRejection,
  type BuildingRequest,
  type SiteBox,
  type SitePlanCtx,
} from './siteCheck';
import { assertTowerHeight } from './towerStack';

const buildPlacementBasements = (
  alias: string,
  footprint: readonly [number, number],
  structureRef: WorldStructureRef | undefined,
  frame: WorldPlacementFrame,
  padElevation: number,
): readonly WorldPlacementBasement[] => {
  const [x, y, z] = frame.position;
  const { facingDeg } = frame;
  const out: WorldPlacementBasement[] = (structureRef?.subterraneanVolumes ?? []).map((v) => {
    const [cx, , cz] = placementWorldPoint(frame, [
      (v.min[0] + v.max[0]) * 0.5,
      0,
      (v.min[2] + v.max[2]) * 0.5,
    ]);
    return {
      alias,
      center: [cx, cz],
      facingDeg,
      halfExtents: [
        Math.max(0.5, (v.max[0] - v.min[0]) * 0.5),
        Math.max(0.5, (v.max[2] - v.min[2]) * 0.5),
      ],
      minY: y + v.min[1],
      maxY: y + v.max[1],
    };
  });
  if (out.length === 0 && y < padElevation - 0.5) {
    out.push({
      alias,
      center: [x, z],
      facingDeg,
      halfExtents: [footprint[0] * 0.5, footprint[1] * 0.5],
      minY: y,
      maxY: padElevation,
    });
  }
  return out;
};

const buildPlacementSubSockets = (
  alias: string,
  structureRef: WorldStructureRef | undefined,
  frame: WorldPlacementFrame,
): readonly WorldSubterraneanSocket[] =>
  (structureRef?.subterraneanSockets ?? []).map((sk) => {
    const [nx, , nz] = placementWorldDirection(frame, sk.normal);
    return {
      placementAlias: alias,
      id: sk.id,
      position: placementWorldPoint(frame, sk.position),
      outwardDir: [nx, nz],
    };
  });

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
        ? {
            stack: {
              levels: req.towerStack.levels,
              frame: req.towerStack.frame,
            },
          }
        : {}),
    },
    doorThreshold: door,
    ...(req.structureRef ? { structureRef: req.structureRef } : {}),
    span: req.span,
    ...(parcelId ? { parcelId } : {}),
  };
};

/** The pad a building would settle on: its lot's level, eased to the street and neighbours. */
export const settledPadY = (
  ctx: SitePlanCtx,
  site: SiteBox,
  lot: Pick<WorldCompiledParcel, 'elevation'>,
): number => {
  const explicit = ctx.spec.flatten.elevation;
  if (explicit !== undefined) return Math.round(explicit);
  return clampPadYToStreetAndNeighbors(ctx, site, Math.round(lot.elevation));
};

/** Cuts a lot for a cleared site and stands the building on it. */
export const settleOnLot = (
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
  req.facingDeg === undefined || angleDiffDeg(req.facingDeg, facingOf(inward)) <= 45;

const parcelCandidates = (ctx: SitePlanCtx, req: BuildingRequest): ScoredSiteCandidate[] => {
  const recipe = resolveSettlementRecipe(ctx.spec, ctx.theme, 0);
  const { parcels } = partitionSettlementCorridors(ctx);
  const edgeById = new Map(ctx.edges.map((e) => [e.id, e]));
  const reqTags = req.building?.tags ?? [];
  const hasSharedUseTag = reqTags.length > 0 && recipe.uses.some((u) => reqTags.includes(u));
  const out: ScoredSiteCandidate[] = [];
  for (const parcel of parcels) {
    if (hasSharedUseTag && !reqTags.includes(parcel.useTag)) continue;
    const pose = fitPoseInParcel(parcel, req.footprint, recipe.setbacks);
    if (!pose) continue;
    if (!facesRequest(req, parcel.inwardNormal)) continue;
    const site = siteBoxAt(
      ctx.env,
      pose.center[0],
      pose.center[1],
      req.facingDeg ?? pose.facingDeg,
      req,
    );
    const at: Xz = [site.position[0], site.position[2]];
    const cleared = checkSiteInParcel(parcel, at, site.facingDeg, site.footprint, recipe.setbacks);
    if (!cleared) continue;
    const edge =
      parcel.entryKind === 'surface' && parcel.entryStreetId !== null
        ? edgeById.get(parcel.entryStreetId)
        : undefined;
    const street: Pick<StreetEdge, 'id' | 'rank'> = edge ?? OPEN_GROUND;
    const dist = Math.hypot(at[0] - ctx.plazaCenter[0], at[1] - ctx.plazaCenter[1]);
    const penalty = districtPenalty(
      req.building,
      districtAt(ctx.zoning, at, street.rank),
      ctx.zoning.theme,
    );
    const tagBonus = reqTags.includes(parcel.useTag) ? -4 : 0;
    out.push({
      site,
      street,
      score: penalty * 8 + dist * 0.1 + cleared.entryDistanceM * 0.25 + tagBonus - 10,
    });
  }
  return out;
};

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
    yield {
      site: siteBoxAt(ctx.env, at[0], at[1], facing, req),
      street: OPEN_GROUND,
    };
  }
}

function* rankedCandidates(ctx: SitePlanCtx, req: BuildingRequest): Generator<SiteCandidate> {
  yield* plazaCandidates(ctx, req).sort((a, b) => a.score - b.score);
  yield* parcelCandidates(ctx, req).sort((a, b) => a.score - b.score);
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
export const seedSettlementAliasAllocator = (ctx: SitePlanCtx): SettlementAliasAllocator =>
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

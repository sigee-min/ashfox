import { compareText } from '@ashfox/internal-contracts';
import type { SourceSpan } from '../../../project/source/contract';
import type { SettlementAliasAllocator } from '../../../project/world/parseVillage';
import type {
  WorldSiteRejection,
  WorldStructureCatalog,
  WorldStructureRef,
  WorldVillagePlacementReport,
} from '../contract';
import { placementsOverlap } from '../footprint';
import { hash2d } from '../../../math/noise';
import { measureSiteTerrain, type StreetEdge, type Xz } from './contract';
import { districtAt } from './districts';
import {
  FRONT_JOGS,
  cutLot,
  frontageStations,
  siteOnFrontage,
  type FrontageStation,
} from './parcels';
import { seedSettlementAliasAllocator, settledPadY, settleOnLot } from './planRequests';
import { resolveSettlementRecipe } from '../settlementThemes';
import { siteProfile, districtPenalty } from './roles';
import { placementHeight } from './towerStack';
import { standingSkyline, keepsSkyline, type SkylineBuilding } from './skyline';
import {
  isPadLevelWithNeighbors,
  siteRejection,
  type BuildingRequest,
  type SiteBox,
  type SitePlanCtx,
} from './siteCheck';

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
  const recipe = resolveSettlementRecipe(run.ctx.spec, run.ctx.theme, 0);
  const gapM = Math.max(run.ctx.theme.scale[run.ctx.zoning.tier].gap, Math.round(recipe.spacing));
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

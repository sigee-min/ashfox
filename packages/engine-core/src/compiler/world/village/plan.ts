import { tagMatcher } from '../../assets/tagQuery';
import type {
  SettlementTheme,
  WorldCompiledRoad,
  WorldCompiledSettlement,
  WorldStructureCatalog,
} from '../contract';
import type { WorldGatePortal } from '../contractCivil';
import type {
  WorldSettlementPalette,
  WorldSettlementSpec,
  WorldSourceUnit,
  WorldVillageSpec,
} from '../../../project/world/contract';
import { failWorldLayout } from '../../../project/world/parseSpec';
import { isPointInPlacement } from '../footprint';
import { assertPlacementLayout } from '../layout';
import { sampleGridBilinear, sampleVoxelColumnElevation } from '../noise';
import type { PlacementResolver } from '../placement';
import { collectGameplayAnchors } from './reservations';
import {
  clampAboveNeighborWater,
  doorThresholdOf,
  gridCellIndex,
  isPointDryAndInBounds,
  sampleBaseHeight,
  settlementSite,
  type PlannedPlacementEntry,
  type PlannedVillage,
  type StreetGraphPlan,
  type VillageTerrainEnv,
  type Xz,
} from './contract';
import { buildRoadCoreLock } from './curbing';
import { districtSelector, fallbackBuildingDistrict } from './districts';
import { compileVillageDressing, dressingSettlements } from './dressing';
import { farmPlotParcel, planFarmPlots } from '../dressing/farmland';
import { buildLotColliders, fitRetainingWalls, traceStaircases } from './groundworks';
import { compileSettlementInfrastructure } from './infrastructure';
import { compileVillageLanes, reassertVillagePlazaSurface } from './lanes';
import { infillStreetFronts } from './lots';
import { createStreetProbe, plazaGradeWeight, type PlazaGradeArea } from './plazaGrade';
import { compileVillagePlinths } from './plinth';
import {
  failUnplaced,
  LANE_STAGES,
  placeRequestedBuildings,
  type LaneStage,
  type UnplacedRequest,
} from './planRequests';
import { inferSettlementTier, villageProfile, isExpandedVillage } from './profiles';
import { resolvePlazaCenter, type ExplicitBuildingDisc } from './streetContext';
import { solveStreetGraph } from './streetGraph';
import { detourGraphEdgesAroundEntries } from './streetDetour';
import { PriorPlacements, type SitePlanCtx } from './siteCheck';
import { applyVillageTerraces } from './terrace';
import type { VillageTreeScope } from './treeUse';
import { LocalSites } from './localSites';
import { planningContext, type IncomingRoadRef } from './planningContext';

const resolveDistrictPalette = (
  spec: WorldSettlementSpec,
  theme: SettlementTheme,
): WorldSettlementPalette => spec.village?.palette ?? theme.palette;

/** Settlement reach: the authored radius, widened only by explicitly positioned buildings. */
const settlementReach = (
  spec: WorldSettlementSpec,
  plazaCenter: Xz,
  entries: readonly PlannedPlacementEntry[],
): number => {
  const placedReach = entries
    .filter((e) => !e.parcelId && !isExpandedVillage(spec))
    .map(
      ({ placement: p }) =>
        Math.hypot(p.position[0] - plazaCenter[0], p.position[2] - plazaCenter[1]) +
        Math.hypot(p.footprint[0], p.footprint[1]) * 0.5 +
        2,
    );
  return Math.round(Math.max(spec.radius, ...placedReach));
};

const gradeWidths = (
  spec: WorldSettlementSpec,
): Pick<PlannedVillage, 'blendWidth' | 'gradeWidth'> => {
  const blendWidth = Math.max(3.5, Math.min(8, spec.flatten.blend * 0.4));
  const gradeWidth = isExpandedVillage(spec) ? Math.max(4, spec.flatten.blend) : blendWidth;
  return { blendWidth, gradeWidth };
};

const buildPlazaGradeArea = (p: PlanStageInput): PlazaGradeArea => {
  const explicitElevation = p.spec.flatten.elevation;
  return {
    plan: p.effectiveVillage.plan,
    // Explicit flattening uses the same rounded reach as terracing.
    radius:
      explicitElevation === undefined ? p.spec.radius : settlementReach(p.spec, p.plazaCenter, []),
    plazaCenter: p.plazaCenter,
    plazaRadius: p.plazaRadius,
    ...(explicitElevation !== undefined ? { explicitElevation } : {}),
    ...gradeWidths(p.spec),
  };
};

const densityPlan = (
  explicit: PlannedVillage['dressing'] | undefined,
  propDensity: number,
): Pick<PlannedVillage, 'dressing' | 'propDensity'> => {
  if (explicit) return { dressing: explicit };
  return {
    propDensity,
    dressing: propDensity < 1 ? 'low' : propDensity > 1 ? 'high' : 'medium',
  };
};

const settlementSafeZone = (spec: WorldSettlementSpec, radius: number): number => {
  if (spec.safeZone > spec.radius * 1.25) return spec.safeZone;
  return isExpandedVillage(spec)
    ? Math.min(radius + 4, Math.max(spec.safeZone, 36))
    : Math.max(spec.safeZone, radius);
};

const collectAuthoredDiscs = (
  spec: WorldSettlementSpec,
  structures: WorldStructureCatalog,
): ExplicitBuildingDisc[] =>
  spec.buildings.flatMap((b) => {
    if (!b.at && !b.offset) return [];
    const ref = structures.get(b.structure);
    if (!ref) return [];
    const x = b.at ? b.at[0] : spec.at[0] + b.offset![0];
    const z = b.at ? b.at[1] : spec.at[1] + b.offset![2];
    return [{ x, z, r: Math.hypot(ref.size[0], ref.size[2]) * 0.5 + 1.5 }];
  });

interface PlanStageInput {
  readonly source: WorldSourceUnit;
  readonly spec: WorldSettlementSpec;
  readonly effectiveVillage: WorldVillageSpec;
  readonly env: VillageTerrainEnv;
  readonly structures: WorldStructureCatalog;
  readonly tier: ReturnType<typeof inferSettlementTier>;
  readonly theme: SettlementTheme;
  readonly fortified: boolean;
  readonly plazaCenter: Xz;
  readonly plazaRadius: number;
  readonly file: string;
  readonly priorPlacements: SitePlanCtx['prior'];
  readonly world: SitePlanCtx['world'];
  readonly incoming: readonly IncomingRoadRef[];
}

const computePlazaElevation = (p: PlanStageInput): number => {
  const idx = gridCellIndex(p.env, p.plazaCenter[0], p.plazaCenter[1]);
  const fallbackY = Math.max(
    p.env.seaLevel + 2,
    sampleBaseHeight(p.env, p.plazaCenter[0], p.plazaCenter[1]),
  );
  return clampAboveNeighborWater(p.env, idx, Math.round(p.spec.flatten.elevation ?? fallbackY));
};

/** The level the settlement will grade a spot to; citadels keep their own stepped terraces. */
const gradePlan = (
  p: PlanStageInput,
  plazaElevation: number,
  area: PlazaGradeArea,
): SitePlanCtx['gradeAt'] => {
  const natural = ([x, z]: Xz): number => sampleBaseHeight(p.env, x, z);
  if (!isExpandedVillage(p.spec) || p.theme?.features.terraces) return natural;
  return (at) => {
    const w = plazaGradeWeight(area, at);
    return natural(at) * (1 - w) + plazaElevation * w;
  };
};

const siteContext = (
  p: PlanStageInput,
  graph: StreetGraphPlan,
  local: LocalSites,
  plazaElevation: number,
  gradeAt: SitePlanCtx['gradeAt'],
): SitePlanCtx => ({
  spec: p.spec,
  env: p.env,
  theme: p.theme,
  zoning: {
    select: districtSelector(p.theme, p.plazaCenter, p.spec.radius),
    env: p.env,
    center: p.plazaCenter,
    plazaRadius: p.plazaRadius,
    plazaElevation,
    radius: p.spec.radius,
    tier: p.tier,
    plan: p.effectiveVillage.plan,
    theme: p.theme,
    waterEdges: graph.waterEdgePoints,
    ...(p.effectiveVillage.districts ? { allowed: p.effectiveVillage.districts } : {}),
  },
  plazaCenter: p.plazaCenter,
  plazaRadius: p.plazaRadius,
  plazaElevation,
  gradeAt,
  nearestStreet: createStreetProbe(graph, p.plazaCenter, plazaElevation),
  edges: graph.edges,
  local,
  prior: p.priorPlacements,
  world: p.world,
  anchors: collectGameplayAnchors(p.source, p.env.fixtures, p.env.growth),
});

interface SitePlan {
  readonly ctx: SitePlanCtx;
  readonly graph: StreetGraphPlan;
  readonly placement: PlannedVillage['placement'];
}

/** Lays streets and buildings once, opening the side lanes at `stage`. */
const planSites = (
  p: PlanStageInput,
  plazaElevation: number,
  gradeArea: PlazaGradeArea,
  stage: LaneStage,
): SitePlan | UnplacedRequest => {
  const local = new LocalSites();
  const gradeAt = gradePlan(p, plazaElevation, gradeArea);
  const { graph, addSideStreets } = solveStreetGraph(
    p.source,
    p.spec,
    p.env,
    p.tier,
    p.theme,
    p.plazaCenter,
    p.plazaRadius,
    p.incoming,
    collectAuthoredDiscs(p.spec, p.structures),
    plazaElevation,
    gradeAt,
    local.entries,
  );
  const ctx = siteContext(p, graph, local, plazaElevation, gradeAt);
  const canBuild = fallbackBuildingDistrict(ctx.zoning) !== undefined;
  const required = p.spec.buildings[0];
  if (!canBuild && required) {
    return failWorldLayout(
      p.file,
      required.span,
      `building district for ${required.alias}`,
      ctx.zoning.allowed ? Object.values(ctx.zoning.allowed).join(', ') : 'no eligible district',
    );
  }
  const unplaced = placeRequestedBuildings(ctx, p.structures, p.file, stage, addSideStreets);
  if (unplaced) return unplaced;
  const placement =
    canBuild && isExpandedVillage(p.spec)
      ? infillStreetFronts(ctx, p.structures)
      : { infillCandidates: 0, vacantLots: [] };
  return { ctx, graph, placement };
};

/** Of the ways side lanes can thread the site, keeps the first that houses the most buildings. */
const planDensestSites = (
  p: PlanStageInput,
  plazaElevation: number,
  gradeArea: PlazaGradeArea,
): SitePlan => {
  let best: SitePlan | null = null;
  let refused: UnplacedRequest | null = null;
  for (const stage of isExpandedVillage(p.spec) ? LANE_STAGES : (['last'] as const)) {
    const plan = planSites(p, plazaElevation, gradeArea, stage);
    if ('req' in plan) refused ??= plan;
    else if (!best || plan.ctx.local.entries.length > best.ctx.local.entries.length) best = plan;
  }
  return best ?? failUnplaced(p.spec, refused!, p.file);
};

const buildVillagePlacementsAndInfra = (p: PlanStageInput): PlannedVillage => {
  const plazaElevation = computePlazaElevation(p);
  const gradeArea = buildPlazaGradeArea(p);
  const sites = planDensestSites(p, plazaElevation, gradeArea);
  const { ctx, placement } = sites;
  const { entries, parcels } = ctx.local;
  const farmPlots = isExpandedVillage(p.spec) ? planFarmPlots(ctx, p.fortified) : [];
  for (const plot of farmPlots) ctx.local.addParcel(farmPlotParcel(plot, ctx.zoning));
  const edges = detourGraphEdgesAroundEntries(
    p.env,
    sites.graph.edges,
    entries,
    isExpandedVillage(p.spec),
  );
  const graph = { ...sites.graph, edges };
  const infra = compileSettlementInfrastructure(
    p.env,
    p.plazaCenter,
    plazaElevation,
    p.fortified,
    p.theme,
    graph,
    parcels,
    entries,
  );
  const radius = settlementReach(p.spec, gradeArea.plazaCenter, entries);
  const v = p.effectiveVillage;
  return {
    name: p.spec.name,
    span: p.spec.span,
    at: p.spec.at,
    ...gradeArea,
    radius,
    safeZone: settlementSafeZone(p.spec, radius),
    theme: p.theme,
    center: v.center,
    ...densityPlan(v.dressing, p.spec.village ? (p.env.propDensity ?? 1) : 0),
    tier: p.tier,
    fortified: p.fortified,
    palette: resolveDistrictPalette(p.spec, p.theme),
    infill: v.infill ?? true,
    plazaElevation,
    mainAxisDeg: graph.vistaAxisDeg,
    ...(graph.vistaTarget ? { vistaTarget: graph.vistaTarget } : {}),
    streetGraph: graph,
    parcels,
    entries,
    retainingWalls: infra.retainingWalls,
    ...(infra.fortification ? { fortification: infra.fortification } : {}),
    quays: infra.quays,
    farmPlots,
    authoredRadius: p.spec.radius,
    placement,
    anchors: ctx.anchors,
    structures: p.structures,
  };
};

const nudgePlazaClearOfAuthored = (
  plazaCenter: Xz,
  spec: WorldSettlementSpec,
  structures: WorldStructureCatalog,
  env: VillageTerrainEnv,
): Xz => {
  for (const b of spec.buildings) {
    if (!b.at && !b.offset) continue;
    const ref = structures.get(b.structure);
    if (!ref) continue;
    const bx = b.at ? b.at[0] : spec.at[0] + b.offset![0];
    const bz = b.at ? b.at[1] : spec.at[1] + b.offset![2];
    const facingDeg = b.facingDeg ?? 0;
    const fp: readonly [number, number] = [ref.size[0], ref.size[2]];
    const box = { position: [bx, 0, bz] as const, facingDeg, footprint: fp };
    if (!isPointInPlacement(box, plazaCenter[0], plazaCenter[1], 1.5)) continue;
    const rad = (facingDeg * Math.PI) / 180;
    const candidate = doorThresholdOf([bx, bz], facingDeg, fp, 3.0);
    if (isPointDryAndInBounds(env, candidate[0], candidate[1], 2)) return candidate;
    return [
      Math.round(bx + Math.sin(rad) * (fp[1] * 0.5 + 3)),
      Math.round(bz + Math.cos(rad) * (fp[1] * 0.5 + 3)),
    ];
  }
  return [Math.round(plazaCenter[0]), Math.round(plazaCenter[1])];
};

const selectPlots = (
  spec: WorldSettlementSpec,
  structures: WorldStructureCatalog,
  file: string,
): WorldSettlementSpec => ({
  ...spec,
  buildings: spec.buildings.map((building) => {
    if (!building.selection) return building;
    const { selection, ...fixed } = building;
    const matches = tagMatcher(selection.query);
    const candidates = [building.structure, ...selection.alternatives];
    const structure = candidates.find((alias) => {
      const ref = structures.get(alias);
      return ref && matches(ref.building?.tags ?? []);
    });
    if (!structure)
      return failWorldLayout(
        file,
        building.span,
        'structure matching plot ' + building.alias,
        candidates.join(', '),
      );
    return { ...fixed, structure };
  }),
});

/** Unified CivilSettlementSolver planning every settlement through StreetGraph -> Districts -> Parcels -> Infill -> Infra. */
const planVillageLayout = (
  source: WorldSourceUnit,
  spec: WorldSettlementSpec,
  env: VillageTerrainEnv,
  structures: WorldStructureCatalog,
  file: string,
  priorPlacements: SitePlanCtx['prior'],
): PlannedVillage => {
  spec = selectPlots(spec, structures, file);
  const { v, tier, plazaRadius } = villageProfile(spec);
  const theme = spec.theme!;
  const fortified = v.fortified ?? theme.fortified ?? theme.scale[tier].fortified;
  const rawPlaza = resolvePlazaCenter(spec, env, file);
  const plazaCenter = nudgePlazaClearOfAuthored(rawPlaza, spec, structures, env);
  const world = planningContext(source);
  return buildVillagePlacementsAndInfra({
    source,
    spec,
    effectiveVillage: v,
    env,
    structures,
    tier,
    theme,
    fortified,
    plazaCenter,
    plazaRadius,
    file,
    priorPlacements,
    world,
    incoming: world.incoming(spec.name, plazaCenter),
  });
};

const buildGatePortals = (v: PlannedVillage, env: VillageTerrainEnv): readonly WorldGatePortal[] =>
  v.streetGraph.gates.map((g) => {
    const idx = gridCellIndex(env, g.pos[0], g.pos[1]);
    const y = Math.round(
      clampAboveNeighborWater(
        env,
        idx,
        sampleGridBilinear(env.heights, env.gridSize, env.size, g.pos[0], g.pos[1]),
      ),
    );
    return {
      id: g.id,
      roadName: g.roadName,
      position: [g.pos[0], y, g.pos[1]],
      outwardDir: g.dir,
      width: g.roadWidth,
    };
  });

/**
 * Unified `CivilSettlementSolver`: compiles EVERY settlement (hamlets, outposts, muster fields,
 * towns, citadels, modern grids) through one harmonic-graded civil-engineering pipeline.
 */
export const compileCivilSettlements = (
  source: WorldSourceUnit,
  env: VillageTerrainEnv,
  structures: WorldStructureCatalog,
  file: string,
): {
  readonly settlements: readonly WorldCompiledSettlement[];
  readonly planned: ReadonlyMap<string, PlannedVillage>;
} => {
  const planned = new Map<string, PlannedVillage>();
  const placedSoFar = new PriorPlacements();
  const plans = source.settlements.map((spec) => {
    const plan = planVillageLayout(source, spec, env, structures, file, placedSoFar);
    applyVillageTerraces(plan, env, source);
    planned.set(spec.name, plan);
    plan.entries.forEach((e) => placedSoFar.add(e.placement));
    return plan;
  });
  assertPlacementLayout(
    plans.flatMap((pv) => pv.entries),
    source.terrain.size,
    file,
  );
  const settlements: WorldCompiledSettlement[] = plans.map((v) => {
    const { lanes, masks } = compileVillageLanes(v, env, file);
    return {
      ...settlementSite(v),
      theme: v.theme,
      gates: buildGatePortals(v, env),
      placements: v.entries.map((e) => e.placement),
      village: {
        theme: v.theme,
        plan: v.plan,
        center: v.center,
        dressing: v.dressing,
        tier: v.tier,
        fortified: v.fortified,
        palette: v.palette,
        vistaAxisDeg: v.mainAxisDeg,
        ...(v.vistaTarget ? { vistaTarget: v.vistaTarget } : {}),
        plazaCenter: v.plazaCenter,
        plazaRadius: v.plazaRadius,
        plazaElevation: v.plazaElevation,
        lanes,
        plinths: [],
        props: [],
        exclusionMasks: masks,
        parcels: v.parcels,
        retainingWalls: v.retainingWalls,
        ...(v.fortification ? { fortification: v.fortification } : {}),
        quays: v.quays,
        farmPlots: v.farmPlots,
      },
    };
  });
  return { settlements, planned };
};

export const prepareVillageSurfaces = (
  settlements: readonly WorldCompiledSettlement[],
  planned: ReadonlyMap<string, PlannedVillage>,
  env: VillageTerrainEnv,
  roads: readonly WorldCompiledRoad[],
) => {
  if (!planned.size) return;
  const roadCoreLock = buildRoadCoreLock(roads, env);
  for (const s of settlements) {
    const plan = planned.get(s.name);
    if (plan && s.village) reassertVillagePlazaSurface(plan, s.village.lanes, env, roadCoreLock);
  }
};

/** Dress only after the final column and road passes. */
export const finalizeCivilSettlements = (
  settlements: readonly WorldCompiledSettlement[],
  planned: ReadonlyMap<string, PlannedVillage>,
  env: VillageTerrainEnv,
  roads: readonly WorldCompiledRoad[],
  trees: VillageTreeScope,
  resolver: PlacementResolver,
): readonly WorldCompiledSettlement[] => {
  const query = dressingSettlements(settlements);
  const levelAt = (x: number, z: number) =>
    Math.round(sampleGridBilinear(env.heights, env.gridSize, env.size, x, z));
  return settlements.map((s) => {
    const plan = planned.get(s.name);
    if (!plan || !s.village) return s;
    const retainingWalls = fitRetainingWalls(plan.retainingWalls, s.village.lanes, levelAt);
    const { props, exclusionMasks, report } = compileVillageDressing(
      {
        ...plan,
        retainingWalls,
        ...(s.village.fortification ? { fortification: s.village.fortification } : {}),
      },
      env,
      s.village.lanes,
      s.village.exclusionMasks,
      roads,
      trees,
      resolver,
      query,
    );
    return {
      ...s,
      gates: buildGatePortals(plan, env),
      village: {
        ...s.village,
        props,
        exclusionMasks,
        placementReport: {
          authoredRadius: plan.authoredRadius,
          ...plan.placement,
          props: report,
        },
      },
    };
  });
};

const reseatFortification = (
  fort: NonNullable<NonNullable<WorldCompiledSettlement['village']>['fortification']>,
  colY: (x: number, z: number) => number,
) => ({
  ...fort,
  wallSegments: fort.wallSegments.map((w) => {
    const baseY = Math.min(colY(w.start[0], w.start[1]), colY(w.end[0], w.end[1]));
    return { ...w, baseY, topY: Math.max(w.topY, baseY + 2) };
  }),
});

/** Reseats lanes, plinths, and fortifications onto final quantized voxel columns. */
export const finalizeVillageColumns = (
  settlements: readonly WorldCompiledSettlement[],
  heights: Float32Array,
  gridSize: number,
  size: number,
  chunkSize: number,
): readonly WorldCompiledSettlement[] => {
  const colY = (x: number, z: number) =>
    sampleVoxelColumnElevation(heights, gridSize, size, chunkSize, x, z);
  return settlements.map((s) => {
    if (!s.village) return s;
    const lanes = s.village.lanes.map((lane) => ({
      ...lane,
      points: lane.points.map(([x, , z]) => [x, colY(x, z), z] as const),
    }));
    const retainingWalls = fitRetainingWalls(s.village.retainingWalls ?? [], lanes, colY);
    const fortification = s.village.fortification
      ? reseatFortification(s.village.fortification, colY)
      : undefined;
    return {
      ...s,
      village: {
        ...s.village,
        lanes,
        retainingWalls,
        staircases: traceStaircases(lanes, colY),
        plinths: compileVillagePlinths(s.placements, heights, gridSize, size, chunkSize),
        ...(fortification ? { fortification } : {}),
        colliders: buildLotColliders(retainingWalls, fortification),
      },
    };
  });
};

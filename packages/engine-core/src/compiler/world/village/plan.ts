import type {
  CivilRegime,
  WorldCompiledParcel,
  WorldCompiledPlacement,
  WorldStructureCatalog,
} from '../contract';
import type {
  WorldSettlementPalette,
  WorldSettlementSpec,
  WorldSourceUnit,
  WorldVillageSpec,
} from '../../../project/world/contract';
import { failWorldLayout } from '../../../project/world/parseSpec';
import { isPointInPlacement } from '../footprint';
import { blockCentre } from '../siteGeometry';
import { TREE_SCALE_TIERS, TREE_SPECIES_META, resolveTreeAsset } from '../treeCatalog';
import {
  clampAboveNeighborWater,
  doorThresholdOf,
  gridCellIndex,
  isPointDryAndInBounds,
  sampleBaseHeight,
  type GameplayAnchor,
  type PlannedPlacementEntry,
  type PlannedVillage,
  type StreetGraphPlan,
  type VillageTerrainEnv,
  type Xz,
} from './contract';
import { allowsDistrict, fallbackBuildingDistrict } from './districts';
import { farmPlotParcel, planFarmPlots } from './farmland';
import { compileSettlementInfrastructure } from './infrastructure';
import { infillStreetFronts } from './lots';
import { plazaGradeWeight, streetLevels, type PlazaGradeArea } from './plazaGrade';
import {
  failUnplaced,
  LANE_STAGES,
  placeRequestedBuildings,
  type LaneStage,
  type UnplacedRequest,
} from './planRequests';
import { inferSettlementTier, SETTLEMENT_TIER_PROFILES } from './profiles';
import { CIVIL_REGIME_PROFILES, resolveCivilRegime, resolveEffectivePalette } from './regime';
import {
  collectIncomingRoads,
  resolvePlazaCenter,
  type ExplicitBuildingDisc,
} from './streetContext';
import { solveStreetGraph } from './streetGraph';
import { detourGraphEdgesAroundEntries } from './streetDetour';
import type { RoadCorridorSeg, SitePlanCtx } from './siteCheck';

const defaultVillageSpec = (): WorldVillageSpec => ({
  plan: 'main_street',
  center: 'none',
  dressing: 'low',
  infill: false,
});

const resolveDistrictPalette = (
  spec: WorldSettlementSpec,
  regime: CivilRegime,
): WorldSettlementPalette => resolveEffectivePalette(regime, spec.village?.palette);

const isExpandedVillage = (spec: WorldSettlementSpec): boolean =>
  spec.village !== undefined && spec.village.infill !== false;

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

interface PlannedVillageBundle {
  readonly spec: WorldSettlementSpec;
  readonly effectiveVillage: WorldVillageSpec;
  readonly structures: WorldStructureCatalog;
  readonly defaultDressing: PlannedVillage['dressing'];
  readonly tier: ReturnType<typeof inferSettlementTier>;
  readonly regime: CivilRegime;
  readonly fortified: boolean;
  readonly gradeArea: PlazaGradeArea;
  readonly plazaElevation: number;
  readonly anchors: readonly GameplayAnchor[];
  readonly graph: StreetGraphPlan;
  readonly parcels: readonly WorldCompiledParcel[];
  readonly entries: readonly PlannedPlacementEntry[];
  readonly infra: ReturnType<typeof compileSettlementInfrastructure>;
  readonly farmPlots: PlannedVillage['farmPlots'];
  readonly placement: PlannedVillage['placement'];
}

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

const buildPlannedVillage = (b: PlannedVillageBundle): PlannedVillage => {
  const v = b.effectiveVillage;
  const radius = settlementReach(b.spec, b.gradeArea.plazaCenter, b.entries);
  const expanded = isExpandedVillage(b.spec);
  const safeZone =
    b.spec.safeZone > b.spec.radius * 1.25
      ? b.spec.safeZone
      : expanded
        ? Math.min(radius + 4, Math.max(b.spec.safeZone, 36))
        : Math.max(b.spec.safeZone, radius);
  return {
    name: b.spec.name,
    span: b.spec.span,
    at: b.spec.at,
    ...b.gradeArea,
    radius,
    safeZone,
    regime: b.regime,
    center: v.center,
    dressing: v.dressing ?? (b.spec.village ? b.defaultDressing : 'low'),
    tier: b.tier,
    fortified: b.fortified,
    palette: resolveDistrictPalette(b.spec, b.regime),
    infill: v.infill ?? true,
    plazaElevation: b.plazaElevation,
    mainAxisDeg: b.graph.vistaAxisDeg,
    ...(b.graph.vistaTarget ? { vistaTarget: b.graph.vistaTarget } : {}),
    streetGraph: b.graph,
    parcels: b.parcels,
    entries: b.entries,
    retainingWalls: b.infra.retainingWalls,
    ...(b.infra.fortification ? { fortification: b.infra.fortification } : {}),
    quays: b.infra.quays,
    farmPlots: b.farmPlots,
    authoredRadius: b.spec.radius,
    placement: b.placement,
    anchors: b.anchors,
    structures: b.structures,
  };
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

/** Corridors of authored roads, marked when the road is this settlement's own. */
const collectSourceRoadCorridors = (
  source: WorldSourceUnit,
  own: WorldSettlementSpec,
): readonly RoadCorridorSeg[] => {
  const anchors = new Map<string, Xz>([
    ...source.settlements.map((s): [string, Xz] => [s.name, s.at]),
    ...source.regions.map((r): [string, Xz] => [r.name, r.at]),
  ]);
  const out: RoadCorridorSeg[] = [];
  for (const r of [...source.roads, ...source.routes]) {
    if ('kind' in r && r.kind === 'ferry') continue;
    const isOwn = [r.from, r.to].some((ref) => ref.kind !== 'point' && ref.name === own.name);
    const pts = [r.from, ...r.through, r.to]
      .map((ref) => (ref.kind === 'point' ? ref.at : anchors.get(ref.name)))
      .filter((p): p is Xz => p !== undefined);
    for (let i = 1; i < pts.length; i += 1) {
      out.push({ a: pts[i - 1]!, b: pts[i]!, halfClear: r.width * 0.5 + 4.5, isOwn });
    }
  }
  for (const br of source.bridges) {
    // The deck turns with its road, so keep a disc that holds it at any heading.
    const halfClear = br.span * 0.5 + (br.width ?? 6) * 0.5 + 3;
    out.push({ a: br.at, b: br.at, halfClear, isOwn: false });
  }
  return out;
};

const collectGameplayAnchors = (source: WorldSourceUnit): readonly GameplayAnchor[] => [
  ...source.pois.map((p): GameplayAnchor => {
    const id = resolveTreeAsset(p.asset);
    if (id !== null && TREE_SPECIES_META[id].tier === 'street') {
      return {
        at: blockCentre([p.at[0], p.at[2]]),
        radius: TREE_SCALE_TIERS.street.maxSpreadM * 0.5,
        streetTree: true,
      };
    }
    return { at: [p.at[0], p.at[2]], radius: 1.5 };
  }),
  ...source.caves.map((c) => ({
    at: [c.entrance[0], c.entrance[2]] as const,
    radius: c.radius + 2,
  })),
  ...source.landmarks.map((l) => ({ at: [l.at[0], l.at[2]] as const, radius: 3 })),
];

interface PlanStageInput {
  readonly source: WorldSourceUnit;
  readonly spec: WorldSettlementSpec;
  readonly effectiveVillage: WorldVillageSpec;
  readonly env: VillageTerrainEnv;
  readonly structures: WorldStructureCatalog;
  readonly defaultDressing: PlannedVillage['dressing'];
  readonly tier: ReturnType<typeof inferSettlementTier>;
  readonly regime: CivilRegime;
  readonly fortified: boolean;
  readonly plazaCenter: Xz;
  readonly plazaRadius: number;
  readonly file: string;
  readonly priorPlacements: readonly WorldCompiledPlacement[];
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
  if (!isExpandedVillage(p.spec) || p.regime === 'castle_citadel') return natural;
  return (at) => {
    const w = plazaGradeWeight(area, at);
    return natural(at) * (1 - w) + plazaElevation * w;
  };
};

const siteContext = (
  p: PlanStageInput,
  graph: StreetGraphPlan,
  entries: PlannedPlacementEntry[],
  plazaElevation: number,
  gradeAt: SitePlanCtx['gradeAt'],
): SitePlanCtx => ({
  spec: p.spec,
  env: p.env,
  regime: p.regime,
  zoning: {
    env: p.env,
    center: p.plazaCenter,
    plazaRadius: p.plazaRadius,
    plazaElevation,
    radius: p.spec.radius,
    tier: p.tier,
    plan: p.effectiveVillage.plan,
    regime: p.regime,
    waterEdges: graph.waterEdgePoints,
    ...(p.effectiveVillage.districts ? { allowed: p.effectiveVillage.districts } : {}),
  },
  plazaCenter: p.plazaCenter,
  plazaRadius: p.plazaRadius,
  plazaElevation,
  gradeAt,
  streetLevelsOf: (edge) => streetLevels(edge, new Map(graph.nodes.map((n) => [n.id, n]))),
  edges: graph.edges,
  entries,
  parcels: [],
  prior: p.priorPlacements,
  keepouts: p.source.settlements
    .filter((s) => s.name !== p.spec.name)
    .map((s) => ({ at: s.at, radius: s.radius })),
  corridors: collectSourceRoadCorridors(p.source, p.spec),
  anchors: collectGameplayAnchors(p.source),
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
  const entries: PlannedPlacementEntry[] = [];
  const gradeAt = gradePlan(p, plazaElevation, gradeArea);
  const { graph, addSideStreets } = solveStreetGraph(
    p.source,
    p.spec,
    p.env,
    p.tier,
    p.regime,
    p.plazaCenter,
    p.plazaRadius,
    collectIncomingRoads(p.source, p.spec.name, p.plazaCenter),
    collectAuthoredDiscs(p.spec, p.structures),
    plazaElevation,
    gradeAt,
    entries,
  );
  const ctx = siteContext(p, graph, entries, plazaElevation, gradeAt);
  const canBuild = fallbackBuildingDistrict(ctx.zoning) !== undefined;
  const required = p.spec.buildings[0];
  if (!canBuild && required) {
    return failWorldLayout(
      p.file,
      required.span,
      `building district for ${required.alias}`,
      'outskirts_farmland only',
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
    else if (!best || plan.ctx.entries.length > best.ctx.entries.length) best = plan;
  }
  return best ?? failUnplaced(p.spec, refused!, p.file);
};

const buildVillagePlacementsAndInfra = (p: PlanStageInput): PlannedVillage => {
  const plazaElevation = computePlazaElevation(p);
  const gradeArea = buildPlazaGradeArea(p);
  const sites = planDensestSites(p, plazaElevation, gradeArea);
  const { ctx, placement } = sites;
  const { entries, parcels } = ctx;
  const farmPlots =
    isExpandedVillage(p.spec) && allowsDistrict(ctx.zoning, 'outskirts_farmland')
      ? planFarmPlots(ctx, p.fortified)
      : [];
  ctx.parcels.push(...farmPlots.map(farmPlotParcel));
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
    p.regime,
    graph,
    parcels,
    entries,
  );
  return buildPlannedVillage({
    spec: p.spec,
    effectiveVillage: p.effectiveVillage,
    structures: p.structures,
    defaultDressing: p.defaultDressing,
    tier: p.tier,
    regime: p.regime,
    fortified: p.fortified,
    gradeArea,
    plazaElevation,
    anchors: ctx.anchors,
    graph,
    parcels,
    entries,
    infra,
    farmPlots,
    placement,
  });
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

/** Unified CivilSettlementSolver planning every settlement through StreetGraph -> Districts -> Parcels -> Infill -> Infra. */
export const planVillageLayout = (
  source: WorldSourceUnit,
  spec: WorldSettlementSpec,
  env: VillageTerrainEnv,
  structures: WorldStructureCatalog,
  defaultDressing: PlannedVillage['dressing'],
  file: string,
  priorPlacements: readonly WorldCompiledPlacement[] = [],
): PlannedVillage => {
  const v = spec.village ?? defaultVillageSpec();
  const tier = inferSettlementTier(v.tier, spec.buildings.length, spec.radius, v.fortified);
  const regime = resolveCivilRegime({
    tier,
    plan: v.plan,
    palette: v.palette,
    explicitPalette: spec.village?.palette !== undefined,
    fortified: v.fortified,
  });
  const regProf = CIVIL_REGIME_PROFILES[regime];
  const fortified =
    v.fortified ??
    (regime === 'modern_urban'
      ? false
      : regime === 'castle_citadel'
        ? true
        : SETTLEMENT_TIER_PROFILES[tier].defaultFortified || regProf.defaultFortified);
  const rawPlaza = resolvePlazaCenter(spec, env, file);
  const plazaCenter = nudgePlazaClearOfAuthored(rawPlaza, spec, structures, env);
  const basePlaza =
    v.center === 'none' ? 5 : tier === 'walled_city' || tier === 'metropolis' ? 9 : 7;
  const plazaRadius = Math.round(Math.min(basePlaza, Math.max(5, spec.radius * 0.24)));
  return buildVillagePlacementsAndInfra({
    source,
    spec,
    effectiveVillage: v,
    env,
    structures,
    defaultDressing,
    tier,
    regime,
    fortified,
    plazaCenter,
    plazaRadius,
    file,
    priorPlacements,
  });
};

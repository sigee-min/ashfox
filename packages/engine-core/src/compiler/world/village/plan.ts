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
import { isPointInPlacement } from '../footprint';
import {
  clampAboveNeighborWater,
  doorThresholdOf,
  gridCellIndex,
  isPointDryAndInBounds,
  sampleBaseHeight,
  type PlannedPlacementEntry,
  type PlannedVillage,
  type VillageTerrainEnv,
  type Xz,
} from './contract';
import { assignDistrictZoning } from './districts';
import { compileSettlementInfrastructure } from './infrastructure';
import { solveBlockParcels } from './parcels';
import { placeAllSettlementEntries } from './planRequests';
import { inferSettlementTier, SETTLEMENT_TIER_PROFILES } from './profiles';
import { CIVIL_REGIME_PROFILES, resolveCivilRegime, resolveEffectivePalette } from './regime';
import {
  collectIncomingRoads,
  resolvePlazaCenter,
  type ExplicitBuildingDisc,
} from './streetContext';
import { solveStreetGraph } from './streetGraph';
import { detourGraphEdgesAroundEntries } from './streetDetour';
import { compileSettlementLots, infillVillageParcels, type RoadCorridorSeg } from './lots';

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

const computeEffectiveRadius = (
  spec: WorldSettlementSpec,
  plazaCenter: Xz,
  entries: readonly PlannedPlacementEntry[],
  parcels: readonly WorldCompiledParcel[],
  tierDefault: number,
): number => {
  const expanded = isExpandedVillage(spec);
  let reach = expanded ? Math.max(spec.radius, tierDefault) : spec.radius;
  for (const e of entries) {
    reach = Math.max(
      reach,
      Math.hypot(
        e.placement.position[0] - plazaCenter[0],
        e.placement.position[2] - plazaCenter[1],
      ) +
        Math.hypot(e.placement.footprint[0], e.placement.footprint[1]) * 0.5 +
        (expanded ? 4 : 2),
    );
  }
  for (const p of parcels) {
    if (p.districtRole === 'outskirts_farmland') continue;
    reach = Math.max(
      reach,
      Math.hypot(p.center[0] - plazaCenter[0], p.center[1] - plazaCenter[1]) +
        Math.max(p.width, p.depth) * 0.5 +
        4,
    );
  }
  return Math.round(reach);
};

interface PlannedVillageBundle {
  readonly spec: WorldSettlementSpec;
  readonly effectiveVillage: WorldVillageSpec;
  readonly structures: WorldStructureCatalog;
  readonly defaultDressing: PlannedVillage['dressing'];
  readonly tier: ReturnType<typeof inferSettlementTier>;
  readonly regime: CivilRegime;
  readonly fortified: boolean;
  readonly plazaCenter: Xz;
  readonly plazaRadius: number;
  readonly plazaElevation: number;
  readonly incoming: ReturnType<typeof collectIncomingRoads>;
  readonly graph: ReturnType<typeof solveStreetGraph>;
  readonly parcels: readonly WorldCompiledParcel[];
  readonly entries: readonly PlannedPlacementEntry[];
  readonly infra: ReturnType<typeof compileSettlementInfrastructure>;
  readonly lots: ReturnType<typeof compileSettlementLots>;
}

const buildPlannedVillage = (b: PlannedVillageBundle): PlannedVillage => {
  const v = b.effectiveVillage;
  const radius = computeEffectiveRadius(
    b.spec,
    b.plazaCenter,
    b.entries,
    b.parcels,
    SETTLEMENT_TIER_PROFILES[b.tier].defaultRadius,
  );
  const expanded = isExpandedVillage(b.spec);
  const safeZone =
    b.spec.safeZone > b.spec.radius * 1.25
      ? b.spec.safeZone
      : expanded
        ? Math.min(radius + 4, Math.max(b.spec.safeZone, 36))
        : Math.max(b.spec.safeZone, radius);
  return {
    name: b.spec.name,
    at: b.spec.at,
    radius,
    safeZone,
    regime: b.regime,
    plan: v.plan,
    center: v.center,
    dressing: v.dressing ?? (b.spec.village ? b.defaultDressing : 'low'),
    tier: b.tier,
    fortified: b.fortified,
    palette: resolveDistrictPalette(b.spec, b.regime),
    infill: v.infill ?? true,
    plazaCenter: b.plazaCenter,
    plazaRadius: b.plazaRadius,
    plazaElevation: b.plazaElevation,
    mainAxisDeg: b.graph.vistaAxisDeg,
    ...(b.graph.vistaTarget ? { vistaTarget: b.graph.vistaTarget } : {}),
    streetGraph: b.graph,
    parcels: b.parcels,
    entries: b.entries,
    retainingWalls: b.infra.retainingWalls,
    staircases: b.infra.staircases,
    ...(b.infra.fortification ? { fortification: b.infra.fortification } : {}),
    quays: b.infra.quays,
    farmPlots: b.lots.farmPlots,
    colliders: b.lots.colliders,
    incomingDirections: b.incoming.map((r) => r.dir),
    ...(b.spec.flatten.elevation !== undefined
      ? { explicitElevation: b.spec.flatten.elevation }
      : {}),
    blendWidth: Math.max(3.5, Math.min(8, b.spec.flatten.blend * 0.4)),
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

const collectSourceRoadCorridors = (source: WorldSourceUnit): readonly RoadCorridorSeg[] => {
  const anchors = new Map<string, Xz>([
    ...source.settlements.map((s): [string, Xz] => [s.name, s.at]),
    ...source.regions.map((r): [string, Xz] => [r.name, r.at]),
  ]);
  const out: RoadCorridorSeg[] = [];
  for (const r of [...source.roads, ...source.routes]) {
    if ('kind' in r && r.kind === 'ferry') continue;
    const pts = [r.from, ...r.through, r.to]
      .map((ref) => (ref.kind === 'point' ? ref.at : anchors.get(ref.name)))
      .filter((p): p is Xz => p !== undefined);
    for (let i = 1; i < pts.length; i += 1) {
      out.push({ a: pts[i - 1]!, b: pts[i]!, halfClear: r.width * 0.5 + 4.5 });
    }
  }
  for (const br of source.bridges) {
    const half = br.span * 0.5 + (br.width ?? 6) * 0.5 + 3.0;
    out.push({ a: [br.at[0] - half, br.at[1]], b: [br.at[0] + half, br.at[1]], halfClear: half });
  }
  return out;
};

const planDistrictParcels = (
  source: WorldSourceUnit,
  spec: WorldSettlementSpec,
  effectiveVillage: WorldVillageSpec,
  env: VillageTerrainEnv,
  tier: ReturnType<typeof inferSettlementTier>,
  regime: CivilRegime,
  fortified: boolean,
  plazaCenter: Xz,
  plazaRadius: number,
  plazaElevation: number,
  incoming: ReturnType<typeof collectIncomingRoads>,
  structures: WorldStructureCatalog,
) => {
  const graph = solveStreetGraph(
    source,
    spec,
    env,
    tier,
    regime,
    fortified,
    plazaCenter,
    plazaRadius,
    incoming,
    collectAuthoredDiscs(spec, structures),
    plazaElevation,
  );
  if (!isExpandedVillage(spec)) return { graph, parcels: [] as readonly WorldCompiledParcel[] };
  const { blocks, floorHints } = assignDistrictZoning(
    graph,
    tier,
    regime,
    effectiveVillage.districts,
  );
  const parcels = [
    ...solveBlockParcels(
      env,
      graph,
      blocks,
      floorHints,
      plazaCenter,
      plazaRadius,
      plazaElevation,
      regime,
      spec.flatten.elevation,
    ),
  ];
  return { graph: { ...graph, blocks }, parcels };
};

const buildInfraAndLots = (
  env: VillageTerrainEnv,
  regime: CivilRegime,
  fortified: boolean,
  plazaCenter: Xz,
  plazaElevation: number,
  graph: ReturnType<typeof planDistrictParcels>['graph'],
  parcels: readonly WorldCompiledParcel[],
  entries: readonly PlannedPlacementEntry[],
) => {
  const infra = compileSettlementInfrastructure(
    env,
    plazaCenter,
    plazaElevation,
    fortified,
    regime,
    graph,
    parcels,
    entries,
  );
  const lots = compileSettlementLots(
    regime,
    parcels,
    entries,
    infra.retainingWalls,
    infra.fortification,
  );
  return { infra, lots };
};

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

const populateInfillEntries = (
  p: PlanStageInput,
  graph: ReturnType<typeof planDistrictParcels>['graph'],
  parcels: WorldCompiledParcel[],
  entries: PlannedPlacementEntry[],
  keepouts: readonly { readonly at: Xz; readonly radius: number }[],
): void => {
  if (!(p.effectiveVillage.infill ?? true)) return;
  infillVillageParcels({
    spec: p.spec,
    structures: p.structures,
    parcels,
    entries,
    plazaCenter: p.plazaCenter,
    plazaRadius: p.plazaRadius,
    edges: graph.edges,
    perimeter: graph.perimeter,
    fortified: p.fortified,
    env: p.env,
    priorPlacements: p.priorPlacements,
    keepouts,
    corridors: collectSourceRoadCorridors(p.source),
  });
};

const resolveEntriesAndDetouredGraph = (
  p: PlanStageInput,
  plazaElevation: number,
  incoming: ReturnType<typeof collectIncomingRoads>,
) => {
  const raw = planDistrictParcels(
    p.source,
    p.spec,
    p.effectiveVillage,
    p.env,
    p.tier,
    p.regime,
    p.fortified,
    p.plazaCenter,
    p.plazaRadius,
    plazaElevation,
    incoming,
    p.structures,
  );
  const parcels = [...raw.parcels];
  const keepouts = p.source.settlements
    .filter((s) => s.name !== p.spec.name)
    .map((s) => ({ at: s.at, radius: s.radius }));
  const entries = [
    ...placeAllSettlementEntries(
      p.spec,
      p.structures,
      parcels,
      p.plazaCenter,
      p.plazaRadius,
      raw.graph.vistaAxisDeg,
      raw.graph.edges,
      p.env,
      p.file,
      p.priorPlacements,
      keepouts,
    ),
  ];
  populateInfillEntries(p, raw.graph, parcels, entries, keepouts);
  const graph = {
    ...raw.graph,
    edges: detourGraphEdgesAroundEntries(
      p.env,
      raw.graph.edges,
      entries,
      isExpandedVillage(p.spec),
    ),
  };
  return { graph, parcels, entries };
};

const buildVillagePlacementsAndInfra = (p: PlanStageInput): PlannedVillage => {
  const incoming = collectIncomingRoads(p.source, p.spec.name, p.plazaCenter);
  const plazaElevation = computePlazaElevation(p);
  const { graph, parcels, entries } = resolveEntriesAndDetouredGraph(p, plazaElevation, incoming);
  const { infra, lots } = buildInfraAndLots(
    p.env,
    p.regime,
    p.fortified,
    p.plazaCenter,
    plazaElevation,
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
    plazaCenter: p.plazaCenter,
    plazaRadius: p.plazaRadius,
    plazaElevation,
    incoming,
    graph,
    parcels,
    entries,
    infra,
    lots,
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

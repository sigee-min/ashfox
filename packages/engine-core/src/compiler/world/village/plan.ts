import type {
  WorldCompiledParcel,
  WorldCompiledPlacement,
  WorldStructureCatalog,
} from '../contract';
import type {
  WorldSettlementPalette,
  WorldSettlementSpec,
  WorldSourceUnit,
} from '../../../project/world/contract';
import {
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
import { collectIncomingRoads, resolvePlazaCenter } from './streetContext';
import { solveStreetGraph } from './streetGraph';
import { synthesizeSettlementLots } from './synthesis';

const resolveDistrictPalette = (spec: WorldSettlementSpec): WorldSettlementPalette =>
  spec.village?.palette ?? 'timber_stone';

const computeEffectiveRadius = (
  spec: WorldSettlementSpec,
  plazaCenter: Xz,
  entries: readonly PlannedPlacementEntry[],
  parcels: readonly WorldCompiledParcel[],
  tierDefault: number,
): number => {
  let reach = Math.max(spec.radius, tierDefault);
  for (const e of entries) {
    reach = Math.max(
      reach,
      Math.hypot(
        e.placement.position[0] - plazaCenter[0],
        e.placement.position[2] - plazaCenter[1],
      ) +
        Math.hypot(e.placement.footprint[0], e.placement.footprint[1]) * 0.5 +
        4,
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
  readonly structures: WorldStructureCatalog;
  readonly defaultDressing: PlannedVillage['dressing'];
  readonly tier: ReturnType<typeof inferSettlementTier>;
  readonly fortified: boolean;
  readonly plazaCenter: Xz;
  readonly plazaRadius: number;
  readonly plazaElevation: number;
  readonly incoming: ReturnType<typeof collectIncomingRoads>;
  readonly graph: ReturnType<typeof solveStreetGraph>;
  readonly parcels: readonly WorldCompiledParcel[];
  readonly entries: readonly PlannedPlacementEntry[];
  readonly infra: ReturnType<typeof compileSettlementInfrastructure>;
  readonly synth: ReturnType<typeof synthesizeSettlementLots>;
}

const buildPlannedVillage = (b: PlannedVillageBundle): PlannedVillage => {
  const v = b.spec.village!;
  const radius = computeEffectiveRadius(
    b.spec,
    b.plazaCenter,
    b.entries,
    b.parcels,
    SETTLEMENT_TIER_PROFILES[b.tier].defaultRadius,
  );
  const safeZone =
    b.spec.safeZone > b.spec.radius * 1.25
      ? b.spec.safeZone
      : Math.min(radius + 4, Math.max(b.spec.safeZone, 36));
  return {
    name: b.spec.name,
    at: b.spec.at,
    radius,
    safeZone,
    plan: v.plan,
    center: v.center,
    dressing: v.dressing ?? b.defaultDressing,
    tier: b.tier,
    fortified: b.fortified,
    palette: resolveDistrictPalette(b.spec),
    infill: v.infill ?? true,
    plazaCenter: b.plazaCenter,
    plazaRadius: b.plazaRadius,
    plazaElevation: b.plazaElevation,
    mainAxisDeg: b.graph.vistaAxisDeg,
    ...(b.graph.vistaTarget ? { vistaTarget: b.graph.vistaTarget } : {}),
    streetGraph: b.graph,
    parcels: b.parcels,
    entries: b.entries,
    synthBuildings: b.synth.synthBuildings,
    retainingWalls: b.infra.retainingWalls,
    staircases: b.infra.staircases,
    ...(b.infra.fortification ? { fortification: b.infra.fortification } : {}),
    quays: b.infra.quays,
    farmPlots: b.synth.farmPlots,
    colliders: b.synth.colliders,
    incomingDirections: b.incoming.map((r) => r.dir),
    ...(b.spec.flatten.elevation !== undefined
      ? { explicitElevation: b.spec.flatten.elevation }
      : {}),
    blendWidth: Math.max(3.5, Math.min(8, b.spec.flatten.blend * 0.4)),
    structures: b.structures,
  };
};

const planDistrictParcels = (
  source: WorldSourceUnit,
  spec: WorldSettlementSpec,
  env: VillageTerrainEnv,
  tier: ReturnType<typeof inferSettlementTier>,
  fortified: boolean,
  plazaCenter: Xz,
  plazaRadius: number,
  incoming: ReturnType<typeof collectIncomingRoads>,
) => {
  const graph = solveStreetGraph(
    source,
    spec,
    env,
    tier,
    fortified,
    plazaCenter,
    plazaRadius,
    incoming,
  );
  const { blocks, floorHints } = assignDistrictZoning(graph, tier, spec.village!.districts);
  const parcels = [
    ...solveBlockParcels(
      env,
      graph,
      blocks,
      floorHints,
      plazaCenter,
      plazaRadius,
      spec.flatten.elevation,
    ),
  ];
  return { graph: { ...graph, blocks }, parcels };
};

const buildInfraAndSynth = (
  spec: WorldSettlementSpec,
  env: VillageTerrainEnv,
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
    graph,
    parcels,
    entries,
  );
  const synth = synthesizeSettlementLots(
    env,
    resolveDistrictPalette(spec),
    spec.village!.infill ?? true,
    parcels,
    entries,
    infra.retainingWalls,
    infra.fortification,
  );
  return { infra, synth };
};

interface PlanStageInput {
  readonly source: WorldSourceUnit;
  readonly spec: WorldSettlementSpec;
  readonly env: VillageTerrainEnv;
  readonly structures: WorldStructureCatalog;
  readonly defaultDressing: PlannedVillage['dressing'];
  readonly tier: ReturnType<typeof inferSettlementTier>;
  readonly fortified: boolean;
  readonly plazaCenter: Xz;
  readonly plazaRadius: number;
  readonly file: string;
  readonly priorPlacements: readonly WorldCompiledPlacement[];
}

const buildVillagePlacementsAndInfra = (p: PlanStageInput): PlannedVillage => {
  const incoming = collectIncomingRoads(p.source, p.spec.name, p.plazaCenter);
  const { graph, parcels } = planDistrictParcels(
    p.source,
    p.spec,
    p.env,
    p.tier,
    p.fortified,
    p.plazaCenter,
    p.plazaRadius,
    incoming,
  );
  const entries = placeAllSettlementEntries(
    p.spec,
    p.structures,
    parcels,
    p.plazaCenter,
    p.plazaRadius,
    graph.vistaAxisDeg,
    graph.edges,
    p.env,
    p.file,
    p.priorPlacements,
  );
  const plazaElevation = Math.round(
    p.spec.flatten.elevation ??
      Math.max(p.env.seaLevel + 2, sampleBaseHeight(p.env, p.plazaCenter[0], p.plazaCenter[1])),
  );
  const { infra, synth } = buildInfraAndSynth(
    p.spec,
    p.env,
    p.fortified,
    p.plazaCenter,
    plazaElevation,
    graph,
    parcels,
    entries,
  );
  return buildPlannedVillage({
    spec: p.spec,
    structures: p.structures,
    defaultDressing: p.defaultDressing,
    tier: p.tier,
    fortified: p.fortified,
    plazaCenter: p.plazaCenter,
    plazaRadius: p.plazaRadius,
    plazaElevation,
    incoming,
    graph,
    parcels,
    entries,
    infra,
    synth,
  });
};

/** Plans a declarative settlement via Street Graph -> Districts -> Parcels -> Infrastructure -> Synthesis. */
export const planVillageLayout = (
  source: WorldSourceUnit,
  spec: WorldSettlementSpec,
  env: VillageTerrainEnv,
  structures: WorldStructureCatalog,
  defaultDressing: PlannedVillage['dressing'],
  file: string,
  priorPlacements: readonly WorldCompiledPlacement[] = [],
): PlannedVillage => {
  const v = spec.village!;
  const tier = inferSettlementTier(
    v.tier,
    v.buildings.length + spec.places.length,
    spec.radius,
    v.fortified,
  );
  const fortified = v.fortified ?? SETTLEMENT_TIER_PROFILES[tier].defaultFortified;
  const plazaCenter = resolvePlazaCenter(spec, env, file);
  const basePlaza =
    v.center === 'none' ? 5 : tier === 'walled_city' || tier === 'metropolis' ? 8.5 : 6.5;
  const plazaRadius = Math.min(basePlaza, Math.max(5.0, spec.radius * 0.24));
  return buildVillagePlacementsAndInfra({
    source,
    spec,
    env,
    structures,
    defaultDressing,
    tier,
    fortified,
    plazaCenter,
    plazaRadius,
    file,
    priorPlacements,
  });
};

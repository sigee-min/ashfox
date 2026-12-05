import type { SourceSpan } from '../../../project/source/contract';
import type { WorldSourceUnit, WorldVillageDressing } from '../../../project/world/contract';
import type {
  WorldCompiledPlacement,
  WorldCompiledRoad,
  WorldCompiledSettlement,
  WorldStructureCatalog,
} from '../contract';
import { assertPlacementLayout } from '../layout';
import { sampleGridBilinear } from '../noise';
import type { PlannedVillage, VillageTerrainEnv } from './contract';
import { compileVillageDressing } from './dressing';
import { compileVillageLanes, reassertVillagePlazaSurface } from './lanes';
import { planVillageLayout } from './plan';
import { applyVillageTerraces } from './terrace';

const plannedToPreliminarySettlement = (v: PlannedVillage): WorldCompiledSettlement => ({
  name: v.name,
  at: v.at,
  radius: v.radius,
  safeZone: v.safeZone,
  padElevation: v.plazaElevation,
  placements: v.entries.map((e) => e.placement),
  village: {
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
    lanes: [],
    plinths: [],
    props: [],
    exclusionMasks: [],
    parcels: v.parcels,
    synthBuildings: v.synthBuildings,
    retainingWalls: v.retainingWalls,
    staircases: v.staircases,
    ...(v.fortification ? { fortification: v.fortification } : {}),
    quays: v.quays,
    farmPlots: v.farmPlots,
    colliders: v.colliders,
  },
});

const collectSpanItems = (
  source: WorldSourceUnit,
  legacy: readonly (WorldCompiledSettlement | null)[],
  planned: ReadonlyMap<string, PlannedVillage>,
): { readonly placement: WorldCompiledPlacement; readonly span: SourceSpan }[] => {
  const items: { placement: WorldCompiledPlacement; span: SourceSpan }[] = [];
  source.settlements.forEach((spec, si) => {
    const leg = legacy[si];
    if (leg) {
      leg.placements.forEach((placement, pi) =>
        items.push({ placement, span: spec.places[pi]!.span }),
      );
      return;
    }
    const pv = planned.get(spec.name);
    if (pv) pv.entries.forEach((e) => items.push({ placement: e.placement, span: e.span }));
  });
  return items;
};

/** Plans declarative settlements, grades contour terraces, and bakes street graphs. */
export const compilePlannedVillages = (
  source: WorldSourceUnit,
  legacy: readonly (WorldCompiledSettlement | null)[],
  env: VillageTerrainEnv,
  structures: WorldStructureCatalog,
  defaultDressing: WorldVillageDressing,
  file: string,
): {
  readonly settlements: readonly WorldCompiledSettlement[];
  readonly planned: ReadonlyMap<string, PlannedVillage>;
} => {
  const planned = new Map<string, PlannedVillage>();
  const placedSoFar: WorldCompiledPlacement[] = [];
  legacy.forEach((s) => {
    if (s) placedSoFar.push(...s.placements);
  });
  const preliminary = source.settlements.map((spec, idx) => {
    if (!spec.village) return legacy[idx]!;
    const plan = planVillageLayout(
      source,
      spec,
      env,
      structures,
      defaultDressing,
      file,
      placedSoFar,
    );
    applyVillageTerraces(plan, env);
    planned.set(spec.name, plan);
    plan.entries.forEach((e) => placedSoFar.push(e.placement));
    return plannedToPreliminarySettlement(plan);
  });
  assertPlacementLayout(collectSpanItems(source, legacy, planned), source.terrain.size, file);
  const settlements = preliminary.map((s) => {
    const plan = planned.get(s.name);
    if (!plan || !s.village) return s;
    const { lanes, masks } = compileVillageLanes(plan, env);
    return { ...s, village: { ...s.village, lanes, exclusionMasks: masks } };
  });
  return { settlements, planned };
};

const reseatStaircases = (
  staircases: NonNullable<WorldCompiledSettlement['village']>['staircases'],
  env: VillageTerrainEnv,
) => {
  if (!staircases?.length) return staircases;
  return staircases.flatMap((st) => {
    const h0 = Math.round(
      sampleGridBilinear(env.heights, env.gridSize, env.size, st.start[0], st.start[2]),
    );
    const h1 = Math.round(
      sampleGridBilinear(env.heights, env.gridSize, env.size, st.end[0], st.end[2]),
    );
    return Math.abs(h1 - h0) >= 1
      ? [
          {
            ...st,
            start: [st.start[0], h0, st.start[2]] as const,
            end: [st.end[0], h1, st.end[2]] as const,
          },
        ]
      : [];
  });
};

/** Re-asserts street/plaza surfaces and places district-aware village props after external roads route. */
export const finalizeDeclarativeVillages = (
  settlements: readonly WorldCompiledSettlement[],
  planned: ReadonlyMap<string, PlannedVillage>,
  env: VillageTerrainEnv,
  roads: readonly WorldCompiledRoad[],
): readonly WorldCompiledSettlement[] =>
  settlements.map((s) => {
    const plan = planned.get(s.name);
    if (!plan || !s.village) return s;
    reassertVillagePlazaSurface(plan, s.village.lanes, env, roads);
    const staircases = reseatStaircases(s.village.staircases, env);
    const { props, exclusionMasks } = compileVillageDressing(
      plan,
      env,
      s.village.lanes,
      s.village.exclusionMasks,
      roads,
      settlements,
    );
    return {
      ...s,
      village: { ...s.village, ...(staircases ? { staircases } : {}), props, exclusionMasks },
    };
  });

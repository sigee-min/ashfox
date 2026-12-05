import type { SourceSpan } from '../../../project/source/contract';
import type { WorldSourceUnit, WorldVillageDressing } from '../../../project/world/contract';
import type {
  WorldCompiledPlacement,
  WorldCompiledRoad,
  WorldCompiledSettlement,
  WorldStructureCatalog,
} from '../contract';
import { assertPlacementLayout } from '../layout';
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
    plazaCenter: v.plazaCenter,
    plazaRadius: v.plazaRadius,
    plazaElevation: v.plazaElevation,
    lanes: [],
    plinths: [],
    props: [],
    exclusionMasks: [],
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

/** Plans declarative villages, grades contour terraces, and bakes plaza/internal lanes. */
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
  const preliminary = source.settlements.map((spec, idx) => {
    if (!spec.village) return legacy[idx]!;
    const plan = planVillageLayout(source, spec, env, structures, defaultDressing, file);
    applyVillageTerraces(plan, env);
    planned.set(spec.name, plan);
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

/** Re-asserts plaza surface and places village dressing props after external roads are routed. */
export const finalizeDeclarativeVillages = (
  settlements: readonly WorldCompiledSettlement[],
  planned: ReadonlyMap<string, PlannedVillage>,
  env: VillageTerrainEnv,
  roads: readonly WorldCompiledRoad[],
): readonly WorldCompiledSettlement[] =>
  settlements.map((s) => {
    const plan = planned.get(s.name);
    if (!plan || !s.village) return s;
    reassertVillagePlazaSurface(plan, s.village.lanes, env);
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
      village: { ...s.village, props, exclusionMasks },
    };
  });

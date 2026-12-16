import type { SourceSpan } from '../../../project/source/contract';
import type { WorldSourceUnit } from '../../../project/world/contract';
import type {
  WorldCompiledPlacement,
  WorldCompiledRoad,
  WorldCompiledSettlement,
  WorldStructureCatalog,
} from '../contract';
import type { WorldGatePortal } from '../contractCivil';
import { assertPlacementLayout } from '../layout';
import { sampleGridBilinear, sampleVoxelColumnElevation } from '../noise';
import {
  clampAboveNeighborWater,
  gridCellIndex,
  type PlannedVillage,
  type VillageTerrainEnv,
} from './contract';
import type { PlacementResolver } from '../placement';
import { settlementSite } from './contract';
import { compileVillageDressing, dressingSettlements } from './dressing';
import type { VillageTreeScope } from './treeUse';
import { fitRetainingWalls, traceStaircases } from './groundworks';
import { buildRoadCoreLock } from './curbing';
import { compileVillageLanes, reassertVillagePlazaSurface } from './lanes';
import { buildLotColliders } from './lotColliders';
import { PriorPlacements } from './siteCheck';
import { planVillageLayout } from './plan';
import { compileVillagePlinths } from './plinth';
import { applyVillageTerraces } from './terrace';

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

const plannedToPreliminarySettlement = (
  v: PlannedVillage,
  env: VillageTerrainEnv,
): WorldCompiledSettlement => ({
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
    lanes: [],
    plinths: [],
    props: [],
    exclusionMasks: [],
    parcels: v.parcels,
    retainingWalls: v.retainingWalls,
    ...(v.fortification ? { fortification: v.fortification } : {}),
    quays: v.quays,
    farmPlots: v.farmPlots,
  },
});

const collectSpanItems = (
  planned: ReadonlyMap<string, PlannedVillage>,
): {
  readonly placement: WorldCompiledPlacement;
  readonly span: SourceSpan;
}[] => {
  const items: { placement: WorldCompiledPlacement; span: SourceSpan }[] = [];
  for (const pv of planned.values()) {
    for (const e of pv.entries) items.push({ placement: e.placement, span: e.span });
  }
  return items;
};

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
  const preliminary = source.settlements.map((spec) => {
    const plan = planVillageLayout(source, spec, env, structures, file, placedSoFar);
    applyVillageTerraces(plan, env, source);
    planned.set(spec.name, plan);
    plan.entries.forEach((e) => placedSoFar.add(e.placement));
    return plannedToPreliminarySettlement(plan, env);
  });
  assertPlacementLayout(collectSpanItems(planned), source.terrain.size, file);
  const settlements = preliminary.map((s) => {
    const plan = planned.get(s.name)!;
    const { lanes, masks } = compileVillageLanes(plan, env, file);
    return {
      ...s,
      gates: buildGatePortals(plan, env),
      village: { ...s.village!, lanes, exclusionMasks: masks },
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
  return settlements.map((s) => {
    const plan = planned.get(s.name);
    if (!plan || !s.village) return s;

    const levelAt = (x: number, z: number) =>
      Math.round(sampleGridBilinear(env.heights, env.gridSize, env.size, x, z));
    const retainingWalls = fitRetainingWalls(plan.retainingWalls, s.village.lanes, levelAt);
    const farmPlots = plan.farmPlots.filter(
      (f) => (env.roadMask[gridCellIndex(env, f.center[0], f.center[1])] ?? 0) < 0.5,
    );
    const pavedFarms = new Set(
      plan.farmPlots.filter((f) => !farmPlots.includes(f)).map((f) => f.parcelId),
    );
    const parcels = pavedFarms.size
      ? (s.village.parcels ?? []).filter((p) => !pavedFarms.has(p.id))
      : s.village.parcels;
    const { props, exclusionMasks, report } = compileVillageDressing(
      {
        ...plan,
        farmPlots,
        ...(pavedFarms.size ? { parcels: plan.parcels.filter((p) => !pavedFarms.has(p.id)) } : {}),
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
        farmPlots,
        ...(parcels ? { parcels } : {}),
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
  heights: Float32Array,
  gridSize: number,
  size: number,
  chunkSize: number,
) => {
  const colY = (x: number, z: number) =>
    sampleVoxelColumnElevation(heights, gridSize, size, chunkSize, x, z);
  return {
    ...fort,
    wallSegments: fort.wallSegments.map((w) => {
      const baseY = Math.min(colY(w.start[0], w.start[1]), colY(w.end[0], w.end[1]));
      return { ...w, baseY, topY: Math.max(w.topY, baseY + 2) };
    }),
  };
};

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
      ? reseatFortification(s.village.fortification, heights, gridSize, size, chunkSize)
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

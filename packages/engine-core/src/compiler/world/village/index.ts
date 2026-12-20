import type {
  WorldCompiledRoad,
  WorldCompiledSettlement,
  WorldStructureCatalog,
} from '../contract';
import type { WorldGatePortal } from '../contractCivil';
import type { WorldSourceUnit } from '../../../project/world/contract';
import { assertPlacementLayout } from '../layout';
import { sampleGridBilinear, sampleVoxelColumnElevation } from '../noise';
import type { PlacementResolver } from '../placement';
import {
  clampAboveNeighborWater,
  gridCellIndex,
  settlementSite,
  type PlannedVillage,
  type VillageTerrainEnv,
} from './contract';
import { buildRoadCoreLock } from './curbing';
import { compileVillageDressing, dressingSettlements } from './dressing';
import { buildLotColliders, fitRetainingWalls, traceStaircases } from './groundworks';
import { compileVillageLanes, reassertVillagePlazaSurface } from './lanes';
import { createVillageFootprintMask } from './padSeal';
import { planVillageLayout } from './plan';
import { compileVillagePlinths } from './plinth';
import { PriorPlacements } from './siteCheck';
import { applyVillageTerraces } from './terrace';
import type { VillageTreeScope } from './treeUse';

export {
  auditGatehouseRoadContinuity,
  auditRetainingWallWalkability,
  auditSkylineHierarchy,
  auditStreetFrontageAlignment,
  auditVillageSettlements,
  auditZeroParcelOverlap,
  type SettlementGateAuditResult,
} from './audit';
export type { VillageTerrainEnv } from './contract';
export { siteProfile } from './roles';
export { sealAndMeasureRoads } from './padSeal';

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
    const rawPlan = planVillageLayout(source, spec, env, structures, file, placedSoFar);
    applyVillageTerraces(rawPlan, env, source);
    const plan: PlannedVillage = {
      ...rawPlan,
      footprintMask: createVillageFootprintMask(rawPlan, env),
    };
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
        retainingThreshold: v.retainingThreshold,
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
    const retainingWalls = fitRetainingWalls(
      plan.retainingWalls,
      s.village.lanes,
      levelAt,
      plan.retainingThreshold,
    );
    const { props, exclusionMasks, report } = compileVillageDressing(
      {
        ...plan,
        retainingWalls,
        ...(s.village.fortification ? { fortification: s.village.fortification } : {}),
      },
      s,
      env,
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
    const retainingWalls = fitRetainingWalls(
      s.village.retainingWalls ?? [],
      lanes,
      colY,
      s.village.retainingThreshold,
    );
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

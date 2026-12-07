import type { SourceSpan } from '../../../project/source/contract';
import type { WorldSourceUnit, WorldVillageDressing } from '../../../project/world/contract';
import type {
  WorldCompiledPlacement,
  WorldCompiledRoad,
  WorldCompiledSettlement,
  WorldGatePortal,
  WorldStructureCatalog,
} from '../contract';
import { assertPlacementLayout } from '../layout';
import { sampleGridBilinear, sampleVoxelColumnElevation } from '../noise';
import {
  clampAboveNeighborWater,
  gridCellIndex,
  type PlannedVillage,
  type VillageTerrainEnv,
} from './contract';
import { compileVillageDressing, reseatVillageProps } from './dressing';
import { compileVillageLanes, reassertVillagePlazaSurface } from './lanes';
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
  name: v.name,
  at: v.at,
  radius: v.radius,
  safeZone: v.safeZone,
  padElevation: v.plazaElevation,
  regime: v.regime,
  gates: buildGatePortals(v, env),
  placements: v.entries.map((e) => e.placement),
  village: {
    regime: v.regime,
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
    staircases: v.staircases,
    ...(v.fortification ? { fortification: v.fortification } : {}),
    quays: v.quays,
    farmPlots: v.farmPlots,
    colliders: v.colliders,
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
  defaultDressing: WorldVillageDressing,
  file: string,
): {
  readonly settlements: readonly WorldCompiledSettlement[];
  readonly planned: ReadonlyMap<string, PlannedVillage>;
} => {
  const planned = new Map<string, PlannedVillage>();
  const placedSoFar: WorldCompiledPlacement[] = [];
  const preliminary = source.settlements.map((spec) => {
    const plan = planVillageLayout(
      source,
      spec,
      env,
      structures,
      defaultDressing,
      file,
      placedSoFar,
    );
    applyVillageTerraces(plan, env, source);
    planned.set(spec.name, plan);
    plan.entries.forEach((e) => placedSoFar.push(e.placement));
    return plannedToPreliminarySettlement(plan, env);
  });
  assertPlacementLayout(collectSpanItems(planned), source.terrain.size, file);
  const settlements = preliminary.map((s) => {
    const plan = planned.get(s.name)!;
    const { lanes, masks } = compileVillageLanes(plan, env);
    return {
      ...s,
      gates: buildGatePortals(plan, env),
      village: { ...s.village!, lanes, exclusionMasks: masks },
    };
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

/** Re-asserts street/plaza surfaces, updates gate portal Ys, and dresses props after external roads route. */
export const finalizeCivilSettlements = (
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
    const { props, exclusionMasks, report } = compileVillageDressing(
      plan,
      env,
      s.village.lanes,
      s.village.exclusionMasks,
      roads,
      settlements,
    );
    return {
      ...s,
      gates: buildGatePortals(plan, env),
      village: {
        ...s.village,
        ...(staircases ? { staircases } : {}),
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
    towers: fort.towers.map((t) => ({ ...t, baseY: colY(t.pos[0], t.pos[1]) })),
    wallSegments: fort.wallSegments.map((w) => {
      const baseY = Math.min(colY(w.start[0], w.start[1]), colY(w.end[0], w.end[1]));
      return { ...w, baseY, topY: Math.max(w.topY, baseY + 2) };
    }),
  };
};

/** Reseats village props, lanes, plinths, and fortifications onto final quantized voxel columns. */
export const finalizeVillageColumns = (
  settlements: readonly WorldCompiledSettlement[],
  heights: Float32Array,
  gridSize: number,
  size: number,
  chunkSize: number,
): readonly WorldCompiledSettlement[] => {
  const colY = (x: number, z: number) =>
    sampleVoxelColumnElevation(heights, gridSize, size, chunkSize, x, z);
  return reseatVillageProps(settlements, heights, gridSize, size, chunkSize).map((s) =>
    s.village
      ? {
          ...s,
          village: {
            ...s.village,
            lanes: s.village.lanes.map((lane) => ({
              ...lane,
              points: lane.points.map((p) => {
                const [rx, rz] = [Math.round(p[0]), Math.round(p[2])];
                return [rx, colY(rx, rz), rz] as const;
              }),
            })),
            plinths: compileVillagePlinths(s.placements, heights, gridSize, size, chunkSize),
            ...(s.village.fortification
              ? {
                  fortification: reseatFortification(
                    s.village.fortification,
                    heights,
                    gridSize,
                    size,
                    chunkSize,
                  ),
                }
              : {}),
          },
        }
      : s,
  );
};

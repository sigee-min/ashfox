import type {
  WorldCompiledLane,
  WorldCompiledRoad,
  WorldCompiledSettlement,
  WorldVillageExclusionMask,
  WorldVillagePlacementReport,
  WorldVillageProp,
} from '../contract';
import { buildWorldLandUseMask } from '../landUse';
import { sampleVoxelColumnElevation } from '../noise';
import { createDressingClearance, dressingRoads } from './clearance';
import type { PlannedVillage, VillageTerrainEnv } from './contract';
import { dressFields } from './fieldDress';
import { isKerbSeated, layKerbs } from './kerbs';
import { reseatUtilityWire } from './modernDress';
import { hangStreetLines } from './overhead';
import { buildVillageFootprintMask } from './padSeal';
import { isWorldPropAsset, propSpecOf } from './propCatalog';
import type { DressingCtx } from './propSite';
import type { VillageTreeScope } from './treeUse';
import {
  dressGates,
  dressModernUrban,
  dressPlaza,
  lightJunctions,
  lightStreets,
  placeCenterpiece,
} from './streetDress';
import { wearStreets } from './streetWear';
import { groundWalls } from './wallBase';
import { doorwayBox, type BuildingYard } from './yardAnchors';
import { dressYards, villageYards } from './yardKits';
import { planVillageTrees, stampVillageTrees } from './villageTrees';

const buildParcelMasks = (village: PlannedVillage): WorldVillageExclusionMask[] =>
  village.entries.map((e) => ({
    kind: 'parcel' as const,
    center: [e.placement.position[0], e.placement.position[2]] as const,
    halfSize: [e.placement.footprint[0] * 0.5 + 2.8, e.placement.footprint[1] * 0.5 + 2.8] as const,
    rotationDeg: e.placement.facingDeg,
  }));

const settlementOf = (
  village: PlannedVillage,
  lanes: readonly WorldCompiledLane[],
  masks: readonly WorldVillageExclusionMask[],
): WorldCompiledSettlement => ({
  name: village.name,
  at: village.at,
  radius: village.radius,
  safeZone: village.safeZone,
  padElevation: village.plazaElevation,
  placements: village.entries.map((e) => e.placement),
  village: {
    plan: village.plan,
    center: village.center,
    dressing: village.dressing,
    plazaCenter: village.plazaCenter,
    plazaRadius: village.plazaRadius,
    plazaElevation: village.plazaElevation,
    lanes,
    plinths: [],
    props: [],
    exclusionMasks: masks,
    ...(village.fortification ? { fortification: village.fortification } : {}),
  },
});

const createDressingContext = (
  village: PlannedVillage,
  env: VillageTerrainEnv,
  lanes: readonly WorldCompiledLane[],
  laneMasks: readonly WorldVillageExclusionMask[],
  roads: readonly WorldCompiledRoad[],
  yards: readonly BuildingYard[],
  trees: VillageTreeScope,
  allSettlements?: readonly WorldCompiledSettlement[],
): DressingCtx => {
  const masks = [...buildParcelMasks(village), ...laneMasks];
  const villageSettlement = settlementOf(village, lanes, masks);
  const settlements = allSettlements
    ? allSettlements.map((s) => (s.name === village.name ? villageSettlement : s))
    : [villageSettlement];
  const pad = Math.max(village.radius, village.safeZone) + 24;
  const landUse = buildWorldLandUseMask({
    gridSize: env.gridSize,
    size: env.size,
    cellSize: env.cellSize,
    heights: env.heights,
    seaLevel: env.seaLevel,
    riverMask: env.riverMask,
    waterLevel: env.waterLevel,
    roadMask: env.roadMask,
    settlements,
    bounds: {
      minX: village.at[0] - pad,
      maxX: village.at[0] + pad,
      minZ: village.at[1] - pad,
      maxZ: village.at[1] + pad,
    },
  });
  return {
    village,
    env,
    lanes,
    roads,
    landUse,
    ...createDressingClearance(
      village,
      lanes,
      dressingRoads(env, roads),
      yards.map(doorwayBox),
      village.anchors,
      env.fixtures,
    ),
    masks,
    tally: new Map(),
    trees,
  };
};

/** Wears the paving in, then clutters its walls, frames it with kerbs and hangs lines over it. */
const finishStreets = (ctx: DressingCtx, yards: readonly BuildingYard[]): void => {
  const { village, env, lanes, roads } = ctx;
  wearStreets(village, lanes, roads, ctx.props, env, buildVillageFootprintMask(village, env));
  groundWalls(ctx, yards);
  layKerbs(ctx);
  hangStreetLines(ctx);
};

/** Places terrain-seated village dressing and reports what was asked for against what fitted. */
export const compileVillageDressing = (
  village: PlannedVillage,
  env: VillageTerrainEnv,
  lanes: readonly WorldCompiledLane[],
  laneMasks: readonly WorldVillageExclusionMask[],
  roads: readonly WorldCompiledRoad[],
  trees: VillageTreeScope,
  allSettlements?: readonly WorldCompiledSettlement[],
): {
  readonly props: readonly WorldVillageProp[];
  readonly exclusionMasks: readonly WorldVillageExclusionMask[];
  readonly report: WorldVillagePlacementReport['props'];
} => {
  const yards = villageYards(village);
  const ctx = createDressingContext(
    village,
    env,
    lanes,
    laneMasks,
    roads,
    yards,
    trees,
    allSettlements,
  );
  if (village.entries.length > 0 || village.center !== 'none') {
    const treeSeed = Math.round(village.at[0] * 31 + village.at[1] * 17) & 0xffff;
    const treeSites = planVillageTrees(village, village.regime, treeSeed, trees.available, yards);
    placeCenterpiece(ctx);
    dressPlaza(ctx, treeSites);
    dressGates(ctx);
    if (village.regime === 'modern_urban') {
      dressModernUrban(ctx, yards);
    } else {
      // Cultivated plots own their growing space before discretionary yard dressing.
      dressFields(ctx);
      dressYards(ctx, yards, treeSites);
    }
    stampVillageTrees(ctx, 'alley', treeSites);
    lightJunctions(ctx);
    if (village.regime !== 'modern_urban') {
      lightStreets(ctx);
      finishStreets(ctx, yards);
    }
  }
  return {
    props: ctx.props,
    exclusionMasks: ctx.masks,
    report: Object.fromEntries([...ctx.tally].sort(([a], [b]) => (a < b ? -1 : 1))),
  };
};

const seatProp = (
  p: WorldVillageProp,
  levelAt: (x: number, z: number) => number,
): WorldVillageProp | null => {
  if (p.kind === 'kerb' && !isKerbSeated(p, levelAt)) return null;
  if (p.asset === 'utility_wire') return reseatUtilityWire(p, levelAt);
  if (isWorldPropAsset(p.asset) && propSpecOf(p.asset).hangs) return p;
  const [x, , z] = p.position;
  return { ...p, position: [x, levelAt(x, z), z] };
};

const seatSettlement = (
  s: WorldCompiledSettlement,
  levelAt: (x: number, z: number) => number,
): WorldCompiledSettlement => {
  if (!s.village) return s;
  const props: WorldVillageProp[] = [];
  let kerb = 0;
  let utilityWires = 0;
  for (const p of s.village.props) {
    const seated = seatProp(p, levelAt);
    if (!seated) continue;
    props.push(seated);
    if (p.kind === 'kerb') kerb++;
    if (p.asset === 'utility_wire') utilityWires++;
  }
  const report = s.village.placementReport;
  const village = { ...s.village, props };
  if (!report) return { ...s, village };
  const counts = { ...report.props };
  for (const [kind, placed] of Object.entries({ kerb, utility_wire: utilityWires })) {
    const row = counts[kind];
    if (row && row.placed !== placed) counts[kind] = { ...row, placed };
  }
  return { ...s, village: { ...village, placementReport: { ...report, props: counts } } };
};

/** Seat fixtures and attached wires on final columns, dropping invalid kerbs and spans. */
export const reseatVillageProps = (
  settlements: readonly WorldCompiledSettlement[],
  heights: Float32Array,
  gridSize: number,
  size: number,
  chunkSize: number,
): readonly WorldCompiledSettlement[] => {
  const levelAt = (x: number, z: number): number =>
    sampleVoxelColumnElevation(heights, gridSize, size, chunkSize, x, z);
  return settlements.map((s) => seatSettlement(s, levelAt));
};

import type {
  WorldCompiledRoad,
  WorldCompiledSettlement,
  WorldVillageExclusionMask,
  WorldVillagePlacementReport,
  WorldVillageProp,
} from '../contract';
import { buildLandUseWindow, settlementAabb, settlementRadius } from '../landUse';
import { WorldBoundsIndex, radiusBounds, type WorldXzBounds } from '../spatialBins';
import { createLazyValue } from '../../../lazy';
import type { PlacementResolver } from '../placement';
import { createDressingClearance, dressingRoads } from './clearance';
import type { PlannedVillage, VillageTerrainEnv } from './contract';
import { dressFields } from '../dressing/fieldDress';
import { layKerbs } from '../dressing/kerbs';

import { hangStreetLines } from '../dressing/overhead';
import { buildVillageFootprintMask } from './padSeal';

import { commitPoleCandidates, type DressingCtx } from './propSite';
import type { VillageTreeScope } from './treeUse';
import {
  dressGates,
  dressModernUrban,
  dressPlaza,
  lightJunctions,
  lightStreets,
  placeCenterpiece,
} from '../dressing/streetDress';
import { wearStreets } from './streetWear';
import { groundWalls } from '../dressing/wallBase';
import { doorwayBox, villageYards, type BuildingYard } from './yardAnchors';
import { dressYards } from '../dressing/yardKits';
import { planVillageTrees, stampVillageTrees } from './villageTrees';

export const dressingSettlements = (sites: readonly WorldCompiledSettlement[]) => {
  const index = createLazyValue(() => {
    const bins = new WorldBoundsIndex<WorldCompiledSettlement>();
    for (const site of sites) bins.add(settlementAabb(site), site);
    return bins;
  });
  return (region: WorldXzBounds, local: WorldCompiledSettlement) => {
    const matches = [local];
    for (const { value } of index().query(region))
      if (value.name !== local.name) matches.push(value);
    return matches;
  };
};

const buildParcelMasks = (village: PlannedVillage): WorldVillageExclusionMask[] =>
  village.entries.map((e) => ({
    kind: 'parcel' as const,
    center: [e.placement.position[0], e.placement.position[2]] as const,
    halfSize: [e.placement.footprint[0] * 0.5 + 2.8, e.placement.footprint[1] * 0.5 + 2.8] as const,
    rotationDeg: e.placement.facingDeg,
  }));

const createDressingContext = (
  village: PlannedVillage,
  settlement: WorldCompiledSettlement,
  env: VillageTerrainEnv,
  roads: readonly WorldCompiledRoad[],
  yards: readonly BuildingYard[],
  trees: VillageTreeScope,
  resolver: PlacementResolver,
  settlements: ReturnType<typeof dressingSettlements>,
): DressingCtx => {
  const lanes = settlement.village?.lanes ?? [];
  const laneMasks = settlement.village?.exclusionMasks ?? [];
  const masks = [...buildParcelMasks(village), ...laneMasks];
  const villageSettlement: WorldCompiledSettlement = {
    ...settlement,
    village: {
      ...settlement.village!,
      exclusionMasks: masks,
    },
  };
  const pad = settlementRadius(villageSettlement) + 24;
  const landUse = buildLandUseWindow(env, radiusBounds(...village.at, pad), (region) =>
    settlements(region, villageSettlement),
  );
  return {
    resolver,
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
      trees.growth,
    ),
    masks,
    tally: new Map(),
    poleCandidates: [],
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
  settlement: WorldCompiledSettlement,
  env: VillageTerrainEnv,
  roads: readonly WorldCompiledRoad[],
  trees: VillageTreeScope,
  resolver: PlacementResolver,
  settlements: ReturnType<typeof dressingSettlements>,
): {
  readonly props: readonly WorldVillageProp[];
  readonly exclusionMasks: readonly WorldVillageExclusionMask[];
  readonly report: WorldVillagePlacementReport['props'];
} => {
  if (!village.entries.length && village.center === 'none')
    return { props: [], exclusionMasks: settlement.village?.exclusionMasks ?? [], report: {} };
  const yards = villageYards(village);
  const ctx = createDressingContext(
    village,
    settlement,
    env,
    roads,
    yards,
    trees,
    resolver,
    settlements,
  );

  const treeSeed = Math.round(village.at[0] * 31 + village.at[1] * 17) & 0xffff;
  const treeSites = planVillageTrees(village, env, treeSeed, trees.available, yards);
  placeCenterpiece(ctx);
  dressPlaza(ctx, treeSites);
  dressGates(ctx);
  if (village.theme.features.street_furniture) {
    dressModernUrban(ctx, yards);
  } else {
    // Cultivated plots own their growing space before discretionary yard dressing.
    dressFields(ctx);
    dressYards(ctx, yards, treeSites);
  }
  stampVillageTrees(ctx, 'alley', treeSites);
  lightJunctions(ctx);
  if (!village.theme.features.street_furniture) {
    lightStreets(ctx);
  }
  commitPoleCandidates(ctx);
  if (!village.theme.features.street_furniture) {
    finishStreets(ctx, yards);
  }
  return {
    props: ctx.props,
    exclusionMasks: ctx.masks,
    report: Object.fromEntries([...ctx.tally].sort(([a], [b]) => (a < b ? -1 : 1))),
  };
};

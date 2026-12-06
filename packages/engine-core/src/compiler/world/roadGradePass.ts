import { WORLD_ROAD_SURFACES, type WorldSourceUnit } from '../../project/world/contract';
import { gradeRoutedPolyline } from './astar';
import { straightenBridgeDeckPoints, toDeckFootprints } from './bridgeAlign';
import { prepareRoadBridgesAndBanks, type ResolvedBridgePlan } from './bridgeSynth';
import type {
  CivilRegime,
  WorldCompiledRoad,
  WorldCompiledSettlement,
  WorldLake,
} from './contract';
import { ensureGentleSpans } from './roadSwitchback';
import type { Xz } from './roadWaypoints';
import { isInsideTunnelOverburden, type TunnelShortcutEdge } from './tunnelRoute';

export interface RoadWater {
  readonly riverMask: Float32Array;
  readonly waterLevel: Float32Array;
  readonly lakes?: readonly WorldLake[];
  readonly floodFloor?: Float32Array;
}

export type RoadItem = WorldSourceUnit['roads'][number] | WorldSourceUnit['routes'][number];

export interface RoutedEntry {
  readonly item: RoadItem;
  readonly kind: 'road' | 'route';
  readonly isModern: boolean;
  readonly regime: CivilRegime | undefined;
  readonly waypoints: readonly Xz[];
  readonly pts2d: readonly Xz[];
  readonly width: number;
  readonly grade: boolean;
  readonly repulsionMask?: Uint8Array;
}

export interface RoadCompileCtx {
  readonly source: WorldSourceUnit;
  readonly regions: ReadonlyMap<string, Xz>;
  readonly settlements: ReadonlyMap<string, WorldCompiledSettlement>;
  readonly buildings: Uint8Array;
  readonly tightBuildings: Uint8Array;
  readonly heights: Float32Array;
  readonly roadMask: Float32Array;
  readonly roadSurface: Uint8Array;
  readonly water: RoadWater;
  readonly lockedPads: Uint8Array;
  readonly gridSize: number;
  readonly cellSize: number;
  readonly file: string;
  readonly caveTunnels: readonly TunnelShortcutEdge[];
}

export const buildRouteOpts = (
  ctx: RoadCompileCtx,
  item: RoadItem,
  kind: 'road' | 'route',
  waypoints: readonly Xz[],
  isModern: boolean,
  bridges: readonly {
    readonly x: number;
    readonly z: number;
    readonly span: number;
    readonly width: number;
  }[],
  buildings: Uint8Array,
  repulsionMask?: Uint8Array,
) => ({
  name: item.name,
  kind,
  ...('kind' in item ? { routeKind: item.kind } : {}),
  isModern,
  waypoints,
  width: item.width,
  maxSlope: bridges.length > 0 ? item.maxSlope * 0.94 : item.maxSlope,
  surface: item.surface,
  surfaceIndex: Math.max(0, WORLD_ROAD_SURFACES.indexOf(item.surface)),
  gradeTerrain: !('kind' in item) || item.kind !== 'ferry',
  heights: ctx.heights,
  roadMask: ctx.roadMask,
  roadSurface: ctx.roadSurface,
  riverMask: ctx.water.riverMask,
  waterLevel: ctx.water.waterLevel,
  ...(ctx.water.floodFloor ? { floodFloor: ctx.water.floodFloor } : {}),
  lockedPads: ctx.lockedPads,
  buildings,
  ...(repulsionMask ? { repulsionMask } : {}),
  ...(ctx.caveTunnels.length > 0 ? { caveTunnels: ctx.caveTunnels } : {}),
  bridges,
  seaLevel: ctx.source.terrain.seaLevel,
  gridSize: ctx.gridSize,
  size: ctx.source.terrain.size,
  cellSize: ctx.cellSize,
});

const buildBridgeWaterEnv = (ctx: RoadCompileCtx) => ({
  heights: ctx.heights,
  waterLevel: ctx.water.waterLevel,
  riverMask: ctx.water.riverMask,
  ...(ctx.water.floodFloor ? { floodFloor: ctx.water.floodFloor } : {}),
  lockedPads: ctx.lockedPads,
  lakes: ctx.water.lakes ?? [],
  seaLevel: ctx.source.terrain.seaLevel,
  gridSize: ctx.gridSize,
  size: ctx.source.terrain.size,
  cellSize: ctx.cellSize,
  ...(ctx.caveTunnels.length > 0
    ? {
        isUnderTunnel: (wx: number, wz: number) =>
          isInsideTunnelOverburden(ctx.caveTunnels, wx, wz),
      }
    : {}),
});

const buildSwitchbackOpts = (
  ctx: RoadCompileCtx,
  entry: RoutedEntry,
  otherBridges: readonly {
    readonly x: number;
    readonly z: number;
    readonly span: number;
    readonly width: number;
  }[],
) => ({
  waypoints: entry.waypoints,
  maxSlope: entry.item.maxSlope,
  roadWidth: entry.item.width,
  seaLevel: ctx.source.terrain.seaLevel,
  heights: ctx.heights,
  riverMask: ctx.water.riverMask,
  waterLevel: ctx.water.waterLevel,
  ...(ctx.water.floodFloor ? { floodFloor: ctx.water.floodFloor } : {}),
  lockedPads: ctx.lockedPads,
  roadMask: ctx.roadMask,
  buildings: ctx.buildings,
  ...(entry.repulsionMask ? { repulsionMask: entry.repulsionMask } : {}),
  otherBridges,
  zones: ctx.source.zones.map((z) => z.bounds),
  gridSize: ctx.gridSize,
  size: ctx.source.terrain.size,
  cellSize: ctx.cellSize,
});

const alignEntryBridgesAndSwitchbacks = (
  ctx: RoadCompileCtx,
  entry: RoutedEntry,
  allBridges: ResolvedBridgePlan[],
) => {
  const { item, kind, regime, pts2d } = entry;
  const routeKind = 'kind' in item ? item.kind : undefined;
  const waterEnv = buildBridgeWaterEnv(ctx);
  const grade = kind === 'road' || routeKind !== 'ferry';
  const plans = prepareRoadBridgesAndBanks(
    ctx.source,
    item.name,
    item.width,
    grade,
    pts2d,
    waterEnv,
    regime,
  );
  const guard = {
    buildings: ctx.tightBuildings,
    gridSize: ctx.gridSize,
    size: ctx.source.terrain.size,
    cellSize: ctx.cellSize,
  };
  const straightened = straightenBridgeDeckPoints(pts2d, plans, guard);
  const otherBridges = ctx.source.bridges
    .filter((b) => b.onRoad !== item.name)
    .map((b) => ({ x: b.at[0], z: b.at[1], span: b.span, width: b.width ?? item.width }));
  const alignedPts2d =
    routeKind === 'ferry'
      ? straightened
      : ensureGentleSpans(straightened, plans, buildSwitchbackOpts(ctx, entry, otherBridges));
  const finalPlans =
    routeKind === 'ferry'
      ? plans
      : prepareRoadBridgesAndBanks(
          ctx.source,
          item.name,
          item.width,
          grade,
          alignedPts2d,
          waterEnv,
          regime,
        );
  const deckReady =
    finalPlans.length > 0
      ? straightenBridgeDeckPoints(alignedPts2d, finalPlans, guard)
      : alignedPts2d;
  allBridges.push(...finalPlans);
  return { plans: finalPlans, alignedPts2d: deckReady };
};

/** Grades a routed road or trail entry along its bridge-aligned and switchback-adjusted path. */
export const gradeSingleRoutedEntry = (
  ctx: RoadCompileCtx,
  entry: RoutedEntry,
  allBridges: ResolvedBridgePlan[],
): WorldCompiledRoad => {
  const { item, kind, isModern, waypoints } = entry;
  const routeKind = 'kind' in item ? item.kind : undefined;
  const { plans, alignedPts2d } = alignEntryBridgesAndSwitchbacks(ctx, entry, allBridges);
  const bridgeBoxes = plans.map((b) => ({ x: b.at[0], z: b.at[1], span: b.span, width: b.width }));
  const graded = gradeRoutedPolyline(
    alignedPts2d,
    buildRouteOpts(ctx, item, kind, waypoints, isModern, bridgeBoxes, ctx.buildings),
    toDeckFootprints(plans),
  );
  return {
    name: item.name,
    kind,
    ...(routeKind ? { routeKind } : {}),
    surface: item.surface,
    width: item.width,
    maxSlopeLimit: item.maxSlope,
    actualMaxSlope: graded.actualMaxSlope,
    points: graded.points,
  };
};

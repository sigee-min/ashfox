import {
  WORLD_ROAD_SURFACES,
  type WorldSourceUnit,
  type WorldWaypointRef,
} from '../../project/world/contract';
import { failWorldBounds, failWorldLayout } from '../../project/world/parseSpec';
import { isInsideWorldSquare } from '../../project/world/validate';
import type { SourceSpan } from '../../project/source/contract';
import { gradeRoutedPolyline, routePath2d } from './astar';
import { straightenBridgeDeckPoints, toDeckFootprints } from './bridgeAlign';
import { prepareRoadBridgesAndBanks, type ResolvedBridgePlan } from './bridgeSynth';
import type {
  CivilRegime,
  WorldCompiledCave,
  WorldCompiledPlacement,
  WorldCompiledRoad,
  WorldCompiledSettlement,
  WorldLake,
} from './contract';
import {
  buildCaveTunnelShortcuts,
  isInsideTunnelOverburden,
  type TunnelShortcutEdge,
} from './tunnelRoute';
import { placementCorners, placementsOverlap } from './footprint';
import {
  assertWaypointsClearOfBuildings,
  buildPoiRepulsion,
  insertMissedBridgeWaypoints,
  lockJunctionPlateaus,
  markBuildingCells,
  resolveRoadWaypoints,
  type Xz,
} from './roadWaypoints';
import { ensureGentleSpans } from './roadSwitchback';

/** Hydrology water state road routing reads: river channels plus lake/sea `waterLevel`. */
interface RoadWater {
  readonly riverMask: Float32Array;
  readonly waterLevel: Float32Array;
  readonly lakes?: readonly WorldLake[];
  readonly floodFloor?: Float32Array;
}

/** Fails when two oriented structure footprints overlap or one leaves the terrain square. */
export const assertPlacementLayout = (
  all: readonly { readonly placement: WorldCompiledPlacement; readonly span: SourceSpan }[],
  size: number,
  file: string,
): void => {
  for (let i = 0; i < all.length; i += 1) {
    const a = all[i]!;
    const outside = placementCorners(a.placement).find(
      ([x, z]) => !isInsideWorldSquare(x, z, size),
    );
    if (outside) {
      failWorldBounds(
        file,
        a.span,
        `place ${a.placement.alias} footprint inside the ${size}m terrain square`,
        `corner (${outside[0].toFixed(2)}, ${outside[1].toFixed(2)})`,
      );
    }
    for (let j = 0; j < i; j += 1) {
      const b = all[j]!;
      if (!placementsOverlap(a.placement, b.placement)) continue;
      failWorldLayout(
        file,
        a.span,
        `place ${a.placement.alias} clear of ${b.placement.settlement}.${b.placement.alias}`,
        `overlapping ${a.placement.footprint[0]}x${a.placement.footprint[1]} and ${b.placement.footprint[0]}x${b.placement.footprint[1]} footprints`,
      );
    }
  }
};

type RoadItem = WorldSourceUnit['roads'][number] | WorldSourceUnit['routes'][number];

interface RoutedEntry {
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

const inferRoadRegime = (
  item: RoadItem,
  refs: readonly WorldWaypointRef[],
  settlements: ReadonlyMap<string, WorldCompiledSettlement>,
): CivilRegime | undefined => {
  if (item.surface === 'asphalt' || item.surface === 'concrete') return 'modern_urban';
  for (const r of refs) {
    if (r.kind !== 'anchor') continue;
    const reg = settlements.get(r.name)?.regime;
    if (reg === 'modern_urban') return 'modern_urban';
    if (reg) return reg;
  }
  return undefined;
};

interface RoadCompileCtx {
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

const maskOtherBridgeFootprints = (
  base: Uint8Array,
  source: WorldSourceUnit,
  roadName: string,
  gridSize: number,
  size: number,
  cellSize: number,
): Uint8Array => {
  const others = source.bridges.filter((b) => b.onRoad !== roadName);
  if (others.length === 0) return base;
  const out = Uint8Array.from(base);
  const half = size * 0.5;
  for (const b of others) {
    const r = b.span * 0.5 + (b.width ?? 6) * 0.5 + 3.0;
    const rc = Math.ceil(r / cellSize);
    const cx = Math.max(0, Math.min(gridSize - 1, Math.round((b.at[0] + half) / cellSize)));
    const cz = Math.max(0, Math.min(gridSize - 1, Math.round((b.at[1] + half) / cellSize)));
    for (let gz = Math.max(0, cz - rc); gz <= Math.min(gridSize - 1, cz + rc); gz += 1) {
      const wz = gz * cellSize - half;
      for (let gx = Math.max(0, cx - rc); gx <= Math.min(gridSize - 1, cx + rc); gx += 1) {
        if (Math.hypot(gx * cellSize - half - b.at[0], wz - b.at[1]) <= r) {
          out[gz * gridSize + gx] = 1;
        }
      }
    }
  }
  return out;
};

const buildRouteOpts = (
  ctx: RoadCompileCtx,
  item: RoadItem,
  kind: 'road' | 'route',
  waypoints: readonly Xz[],
  isModern: boolean,
  bridges: readonly { x: number; z: number; span: number; width: number }[],
  buildings: Uint8Array,
  repulsionMask?: Uint8Array,
) => {
  const routeKind = 'kind' in item ? item.kind : undefined;
  return {
    name: item.name,
    kind,
    ...(routeKind ? { routeKind } : {}),
    waypoints,
    width: item.width,
    maxSlope: item.maxSlope,
    isModern,
    gradeTerrain: routeKind !== 'ferry',
    seaLevel: ctx.source.terrain.seaLevel,
    heights: ctx.heights,
    roadMask: ctx.roadMask,
    roadSurface: ctx.roadSurface,
    surfaceIndex: Math.max(0, WORLD_ROAD_SURFACES.indexOf(item.surface)),
    riverMask: ctx.water.riverMask,
    waterLevel: ctx.water.waterLevel,
    ...(ctx.water.floodFloor ? { floodFloor: ctx.water.floodFloor } : {}),
    bridges,
    lockedPads: ctx.lockedPads,
    buildings,
    ...(repulsionMask ? { repulsionMask } : {}),
    ...(ctx.caveTunnels.length > 0 ? { caveTunnels: ctx.caveTunnels } : {}),
    gridSize: ctx.gridSize,
    size: ctx.source.terrain.size,
    cellSize: ctx.cellSize,
  };
};

const clearWaypointMaskCells = (
  ctx: RoadCompileCtx,
  waypoints: readonly (readonly [number, number])[],
  width: number,
  routeBuildings: Uint8Array,
): void => {
  const half = ctx.source.terrain.size * 0.5;
  const clrRad = Math.max(1.5, width * 0.4);
  const clrCells = Math.ceil(clrRad / ctx.cellSize);
  for (const [wx, wz] of waypoints) {
    const cx = Math.max(0, Math.min(ctx.gridSize - 1, Math.round((wx + half) / ctx.cellSize)));
    const cz = Math.max(0, Math.min(ctx.gridSize - 1, Math.round((wz + half) / ctx.cellSize)));
    for (
      let gz = Math.max(0, cz - clrCells);
      gz <= Math.min(ctx.gridSize - 1, cz + clrCells);
      gz += 1
    ) {
      for (
        let gx = Math.max(0, cx - clrCells);
        gx <= Math.min(ctx.gridSize - 1, cx + clrCells);
        gx += 1
      ) {
        if (Math.hypot(gx - cx, gz - cz) * ctx.cellSize <= clrRad) {
          routeBuildings[gz * ctx.gridSize + gx] = 0;
        }
      }
    }
  }
};

const routeSingleEntry = (
  ctx: RoadCompileCtx,
  item: RoadItem,
  kind: 'road' | 'route',
): RoutedEntry => {
  const routeKind = 'kind' in item ? item.kind : undefined;
  const isFerry = routeKind === 'ferry';
  const refs = [item.from, ...item.through, item.to];
  let waypoints = resolveRoadWaypoints(refs, item.name, ctx.regions, ctx.settlements, isFerry);
  assertWaypointsClearOfBuildings(item, waypoints, ctx.settlements, ctx.file);
  const regime = inferRoadRegime(item, refs, ctx.settlements);
  const isModern = regime === 'modern_urban';
  const repulsionMask = buildPoiRepulsion(ctx.source, waypoints, ctx.gridSize);
  const routeBuildings = maskOtherBridgeFootprints(
    ctx.buildings,
    ctx.source,
    item.name,
    ctx.gridSize,
    ctx.source.terrain.size,
    ctx.cellSize,
  );
  clearWaypointMaskCells(ctx, waypoints, item.width, routeBuildings);
  const bridges = ctx.source.bridges
    .filter((b) => b.onRoad === item.name)
    .map((b) => ({ x: b.at[0], z: b.at[1], span: b.span, width: b.width ?? item.width }));
  const routeOpts = buildRouteOpts(
    ctx,
    item,
    kind,
    waypoints,
    isModern,
    bridges,
    routeBuildings,
    repulsionMask,
  );
  let pts2d = routePath2d(routeOpts);
  const adjusted = !isFerry ? insertMissedBridgeWaypoints(pts2d, waypoints, bridges) : null;
  if (adjusted) {
    assertWaypointsClearOfBuildings(item, adjusted, ctx.settlements, ctx.file);
    waypoints = adjusted;
    pts2d = routePath2d({ ...routeOpts, waypoints: adjusted });
  }
  return {
    item,
    kind,
    isModern,
    regime,
    waypoints,
    pts2d,
    width: item.width,
    grade: !isFerry,
    repulsionMask,
  };
};

const buildBridgeWaterOpts = (ctx: RoadCompileCtx) => ({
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

const buildGentleSpanOpts = (ctx: RoadCompileCtx, entry: RoutedEntry) => ({
  waypoints: entry.waypoints,
  maxSlope: entry.item.maxSlope,
  roadWidth: entry.item.width,
  seaLevel: ctx.source.terrain.seaLevel,
  heights: ctx.heights,
  riverMask: ctx.water.riverMask,
  waterLevel: ctx.water.waterLevel,
  ...(ctx.water.floodFloor ? { floodFloor: ctx.water.floodFloor } : {}),
  lockedPads: ctx.lockedPads,
  buildings: ctx.buildings,
  ...(entry.repulsionMask ? { repulsionMask: entry.repulsionMask } : {}),
  otherBridges: ctx.source.bridges
    .filter((b) => b.onRoad !== entry.item.name)
    .map((b) => ({ x: b.at[0], z: b.at[1], span: b.span, width: b.width ?? entry.item.width })),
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
  const plans = prepareRoadBridgesAndBanks(
    ctx.source,
    item.name,
    item.width,
    kind === 'road' || routeKind !== 'ferry',
    pts2d,
    buildBridgeWaterOpts(ctx),
    regime,
  );
  allBridges.push(...plans);
  const straightened = straightenBridgeDeckPoints(pts2d, plans, {
    buildings: ctx.tightBuildings,
    gridSize: ctx.gridSize,
    size: ctx.source.terrain.size,
    cellSize: ctx.cellSize,
  });
  const alignedPts2d =
    routeKind === 'ferry'
      ? straightened
      : ensureGentleSpans(straightened, plans, buildGentleSpanOpts(ctx, entry));
  return { plans, alignedPts2d };
};

const gradeSingleRoutedEntry = (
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

/** Routes paths to Gate Portals, locks junctions, synthesizes crossings, and 3-band grades roads. */
export const compileRoadNetwork = (
  source: WorldSourceUnit,
  settlements: readonly WorldCompiledSettlement[],
  lockedPads: Uint8Array,
  heights: Float32Array,
  roadMask: Float32Array,
  roadSurface: Uint8Array,
  water: RoadWater,
  gridSize: number,
  cellSize: number,
  file: string,
  caves: readonly WorldCompiledCave[] = [],
): {
  readonly roads: readonly WorldCompiledRoad[];
  readonly bridgePlans: readonly ResolvedBridgePlan[];
} => {
  const ctx: RoadCompileCtx = {
    source,
    regions: new Map<string, Xz>(source.regions.map((r) => [r.name, r.at])),
    settlements: new Map(settlements.map((s) => [s.name, s])),
    buildings: markBuildingCells(settlements, gridSize, source.terrain.size, 1.35),
    tightBuildings: markBuildingCells(settlements, gridSize, source.terrain.size, 0.4),
    heights,
    roadMask,
    roadSurface,
    water,
    lockedPads,
    gridSize,
    cellSize,
    file,
    caveTunnels: buildCaveTunnelShortcuts(caves),
  };
  const entries = [
    ...source.roads.map((item) => ({ item, kind: 'road' as const })),
    ...source.routes.map((item) => ({ item, kind: 'route' as const })),
  ];
  const routed = entries.map(({ item, kind }) => routeSingleEntry(ctx, item, kind));
  lockJunctionPlateaus(
    routed,
    heights,
    water.waterLevel,
    water.floodFloor,
    lockedPads,
    gridSize,
    source.terrain.size,
    cellSize,
    source.terrain.seaLevel,
  );
  const bridgePlans: ResolvedBridgePlan[] = [];
  const roads = routed.map((entry) => gradeSingleRoutedEntry(ctx, entry, bridgePlans));
  return { roads, bridgePlans };
};

import { createRoadBudget } from './roadRaster';
import { ROAD_SURFACES } from './roadSurface';
import type { WorldSourceUnit, WorldWaypointRef } from '../../project/world/contract';
import { failWorldBounds, failWorldLayout } from '../../project/world/parseSpec';
import { isInsideWorldSquare } from '../../project/world/validate';
import type { SourceSpan } from '../../project/source/contract';
import { createRoadRouter } from './astar';
import type { ResolvedBridgePlan } from './bridgeSynth';
import type {
  CivilRegime,
  WorldCompiledCave,
  WorldCompiledPlacement,
  WorldCompiledRoad,
  WorldCompiledSettlement,
} from './contract';
import { buildCaveTunnelShortcuts } from './tunnelRoute';
import { boundsOverlap, WorldSpatialBins, type WorldXzBounds } from './spatialBins';
import { placementBounds, placementCorners, placementsOverlap } from './footprint';
import {
  buildRouteOpts,
  gradeSingleRoutedEntry,
  type RoadCompileCtx,
  type RoadItem,
  type RoadWater,
  type RoutedEntry,
} from './roadGradePass';
import { lockJunctionPlateaus } from './roadJunctions';
import {
  assertWaypointsClearOfBuildings,
  createRoadRepulsion,
  insertMissedBridgeWaypoints,
  markBuildingCells,
  resolveRoadWaypoints,
  type Xz,
} from './roadWaypoints';

const PLACEMENT_BIN_M = 16;

/** Fails when placement aliases duplicate within a settlement or footprints overlap / leave bounds. */
export const assertPlacementLayout = (
  all: readonly {
    readonly placement: WorldCompiledPlacement;
    readonly span: SourceSpan;
  }[],
  size: number,
  file: string,
): void => {
  const seenAliases = new Set<string>();
  const prior = new WorldSpatialBins<{
    readonly bounds: WorldXzBounds;
    readonly placement: WorldCompiledPlacement;
  }>(PLACEMENT_BIN_M);
  for (const a of all) {
    const aliasKey = `${a.placement.settlement}\0${a.placement.alias}`;
    if (seenAliases.has(aliasKey)) {
      failWorldLayout(
        file,
        a.span,
        `unique placement alias in ${a.placement.settlement}`,
        a.placement.alias,
      );
    }
    seenAliases.add(aliasKey);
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
    const bounds = placementBounds(a.placement);
    const b = prior.findFirst(
      bounds,
      (candidate) =>
        boundsOverlap(bounds, candidate.bounds) &&
        placementsOverlap(a.placement, candidate.placement),
    );
    if (b) {
      failWorldLayout(
        file,
        a.span,
        `place ${a.placement.alias} clear of ${b.placement.settlement}.${b.placement.alias}`,
        `overlapping ${a.placement.footprint[0]}x${a.placement.footprint[1]} and ${b.placement.footprint[0]}x${b.placement.footprint[1]} footprints`,
      );
    }
    prior.add(bounds, { bounds, placement: a.placement });
  }
};

const inferRoadRegime = (
  item: RoadItem,
  refs: readonly WorldWaypointRef[],
  settlements: ReadonlyMap<string, WorldCompiledSettlement>,
): CivilRegime | undefined => {
  if (ROAD_SURFACES[item.surface].profile === 'modern') return 'modern_urban';
  for (const r of refs) {
    if (r.kind !== 'anchor') continue;
    const reg = settlements.get(r.name)?.regime;
    if (reg === 'modern_urban') return 'modern_urban';
    if (reg) return reg;
  }
  return undefined;
};

const maskOtherBridgeFootprints = (
  overrides: Map<number, boolean>,
  source: WorldSourceUnit,
  roadName: string,
  gridSize: number,
  size: number,
  cellSize: number,
): void => {
  const others = source.bridges.filter((b) => b.onRoad !== roadName);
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
          overrides.set(gz * gridSize + gx, true);
        }
      }
    }
  }
};

const clearWaypointMaskCells = (
  ctx: RoadCompileCtx,
  waypoints: readonly (readonly [number, number])[],
  width: number,
  clear: (index: number) => void,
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
          clear(gz * ctx.gridSize + gx);
        }
      }
    }
  }
};

export const routeBlocker = (ctx: RoadCompileCtx, item: RoadItem, waypoints: readonly Xz[]) => {
  const overrides = new Map<number, boolean>();
  maskOtherBridgeFootprints(
    overrides,
    ctx.source,
    item.name,
    ctx.gridSize,
    ctx.source.terrain.size,
    ctx.cellSize,
  );
  clearWaypointMaskCells(ctx, waypoints, item.width, (index) => overrides.set(index, false));
  return (index: number) => overrides.get(index) ?? ctx.buildings[index] === 1;
};

interface RoutingContext extends RoadCompileCtx {
  readonly route: ReturnType<typeof createRoadRouter>;
  readonly repulsion: ReturnType<typeof createRoadRepulsion>;
}

const resolveEntryPath = (
  ctx: RoutingContext,
  item: RoadItem,
  kind: 'road' | 'route',
  waypoints: readonly Xz[],
  isModern: boolean,
  isFerry: boolean,
) => {
  const bridges = ctx.source.bridges
    .filter((b) => b.onRoad === item.name)
    .map((b) => ({ x: b.at[0], z: b.at[1], span: b.span, width: b.width ?? item.width }));
  const plan = (points: readonly Xz[]) => {
    const repelled = ctx.repulsion(points);
    const blocked = routeBlocker(ctx, item, points);
    const pts2d = ctx.route(
      buildRouteOpts(ctx, item, kind, points, isModern, bridges, blocked, repelled),
    );
    if (!pts2d)
      return failWorldLayout(
        ctx.file,
        item.span,
        `clear path for ${kind} ${item.name}`,
        `unreachable waypoints ${points.map((p) => p.join(', ')).join(' to ')}`,
      );
    return { waypoints: points, pts2d, repelled, blocked };
  };
  const first = plan(waypoints);
  const adjusted = !isFerry ? insertMissedBridgeWaypoints(first.pts2d, waypoints, bridges) : null;
  if (!adjusted) return first;
  assertWaypointsClearOfBuildings(item, adjusted, ctx.settlements, ctx.file);
  return plan(adjusted);
};

const prepareEntry = (ctx: RoutingContext, item: RoadItem, kind: 'road' | 'route') => {
  const isFerry = 'kind' in item && item.kind === 'ferry';
  const refs = [item.from, ...item.through, item.to];
  const initWaypoints = resolveRoadWaypoints(
    refs,
    item.name,
    ctx.regions,
    ctx.settlements,
    isFerry,
  );
  assertWaypointsClearOfBuildings(item, initWaypoints, ctx.settlements, ctx.file);
  const regime = inferRoadRegime(item, refs, ctx.settlements);
  const isModern = regime === 'modern_urban';
  return {
    item,
    kind,
    isModern,
    regime,
    waypoints: initWaypoints,
    width: item.width,
    grade: !isFerry,
  };
};

const routeNetwork = (ctx: RoutingContext): RoutedEntry[] => {
  const { source, gridSize, cellSize, file } = ctx;
  const grid = { size: source.terrain.size, gridSize, cellSize };
  const estimate = createRoadBudget(grid, file);
  const resolved = createRoadBudget(grid, file);
  const entries = [
    ...source.roads.map((item) => prepareEntry(ctx, item, 'road')),
    ...source.routes.map((item) => prepareEntry(ctx, item, 'route')),
  ];
  for (const entry of entries) estimate(entry, entry.waypoints, 'waypoints');
  return entries.map((entry) => {
    const path = resolveEntryPath(
      ctx,
      entry.item,
      entry.kind,
      entry.waypoints,
      entry.isModern,
      !entry.grade,
    );
    resolved(entry, path.pts2d, 'resolved');
    return { ...entry, ...path };
  });
};

const buildRoadCompileCtx = (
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
  caves: readonly WorldCompiledCave[],
): RoutingContext => ({
  route: createRoadRouter(gridSize),
  repulsion: createRoadRepulsion(source, gridSize),
  source,
  regions: new Map<string, Xz>(source.regions.map((r) => [r.name, r.at])),
  settlements: new Map(settlements.map((s) => [s.name, s])),
  ...markBuildingCells(settlements, gridSize, source.terrain.size),
  heights,
  roadMask,
  roadSurface,
  water,
  lockedPads,
  gridSize,
  cellSize,
  file,
  caveTunnels: buildCaveTunnelShortcuts(caves),
});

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
  if (!source.roads.length && !source.routes.length) return { roads: [], bridgePlans: [] };
  const ctx = buildRoadCompileCtx(
    source,
    settlements,
    lockedPads,
    heights,
    roadMask,
    roadSurface,
    water,
    gridSize,
    cellSize,
    file,
    caves,
  );
  const routed = routeNetwork(ctx);
  lockJunctionPlateaus(
    routed,
    heights,
    water.waterLevel,
    water.riverMask,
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

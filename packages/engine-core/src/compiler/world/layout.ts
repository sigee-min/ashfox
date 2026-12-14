import { MODERN_REGIME } from './village/regime';
import { createRoadBudget, roadTraits, type RoadPath } from './roadRaster';
import { ROAD_SURFACES } from './roadSurface';
import type { WorldSourceUnit, WorldWaypointRef } from '../../project/world/contract';
import { failWorldBounds, failWorldLayout } from '../../project/world/parseSpec';
import { isInsideWorldSquare } from '../../project/world/validate';
import type { SourceSpan } from '../../project/source/contract';
import { insertMissedBridgeWaypoints } from './bridgeWaypoints';
import { indexRoadBridges, indexBridgeReach } from './roadBridges';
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
import { boundsOverlap, radiusBounds, WorldSpatialBins, type WorldXzBounds } from './spatialBins';
import { placementBounds, placementCorners, placementsOverlap } from './footprint';
import {
  buildRouteOpts,
  gradeSingleRoutedEntry,
  type ApproachConstraints,
  type RoadCompileCtx,
  type RoadWater,
} from './roadGradePass';
import { lockJunctionPlateaus } from './roadJunctions';
import {
  assertWaypointsClearOfBuildings,
  createRoadRepulsion,
  indexRoadBuildings,
  markBuildingCells,
  resolveRoadWaypoints,
  type Xz,
} from './roadWaypoints';

type RoadItem = RoadPath['item'];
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
  if (ROAD_SURFACES[item.surface].profile === 'modern') return MODERN_REGIME;
  for (const r of refs) {
    if (r.kind !== 'anchor') continue;
    const reg = settlements.get(r.name)?.regime;
    if (reg) return reg;
  }
  return undefined;
};

// Index waypoint centres, never the cells in their disks. Clear terrain needs no overrides.
export const routeBlocker = (ctx: RoadCompileCtx, item: RoadItem, waypoints: readonly Xz[]) => {
  const { gridSize, cellSize, buildings, bridges } = ctx;
  const half = ctx.source.terrain.size * 0.5;
  const radius = Math.max(1.5, item.width * 0.4);
  const cells = Math.ceil(radius / cellSize);
  const cell = (v: number) =>
    Math.max(0, Math.min(gridSize - 1, Math.round((v + half) / cellSize)));
  const exemptions = new WorldSpatialBins<Xz>(cells);
  for (const [x, z] of waypoints) {
    const cx = cell(x),
      cz = cell(z);
    exemptions.add(radiusBounds(cx, cz, cells), [cx, cz]);
  }
  return (index: number) => {
    const x = index % gridSize,
      z = (index - x) / gridSize;
    if (
      buildings[index] !== 1 &&
      !bridges.blocked(item.name, x * cellSize - half, z * cellSize - half)
    )
      return false;
    return !exemptions
      .at(x, z)
      ?.some(({ value: [cx, cz] }) => Math.hypot(x - cx, z - cz) * cellSize <= radius);
  };
};

interface RoutingContext extends RoadCompileCtx {
  readonly buildingAt: ReturnType<typeof indexRoadBuildings>;
  readonly route: ReturnType<typeof createRoadRouter>;
  readonly repulsion: ReturnType<typeof createRoadRepulsion>;
}

const resolveEntryPath = (
  ctx: RoutingContext,
  entry: RoadPath,
  waypoints: readonly Xz[],
  estimate: ReturnType<typeof createRoadBudget>,
) => {
  const { item } = entry;
  const { kind, grade } = roadTraits(entry);
  const bridges = ctx.bridges.owned(item.name);
  const bridgeReach = indexBridgeReach(bridges);
  const plan = (points: readonly Xz[]) => {
    const repelled = ctx.repulsion(points);
    const blocked = routeBlocker(ctx, item, points);
    const spline = ctx.route({
      ...buildRouteOpts(ctx, entry, points, bridges.length, blocked, repelled),
      bridgeReach,
    });
    if (!spline)
      return failWorldLayout(
        ctx.file,
        item.span,
        `clear path for ${kind} ${item.name}`,
        `unreachable waypoints ${points.map((p) => p.join(', ')).join(' to ')}`,
      );
    return { waypoints: points, ...spline, repelled, blocked };
  };
  const first = plan(waypoints);
  const adjusted = grade ? insertMissedBridgeWaypoints(first, waypoints, bridges) : null;
  if (!adjusted) return first;
  estimate(entry, adjusted, 'waypoints');
  assertWaypointsClearOfBuildings(item, adjusted, ctx.buildingAt, ctx.file);
  return plan(adjusted);
};

type PreparationContext = Omit<RoutingContext, 'bridges'>;

const prepareEntry = (ctx: PreparationContext, item: RoadItem) => {
  const refs = [item.from, ...item.through, item.to];
  const regime = inferRoadRegime(item, refs, ctx.settlements);
  const { grade } = roadTraits({ item, regime });
  const initWaypoints = resolveRoadWaypoints(refs, item.name, ctx.regions, ctx.settlements, !grade);
  assertWaypointsClearOfBuildings(item, initWaypoints, ctx.buildingAt, ctx.file);
  return {
    item,
    regime,
    waypoints: initWaypoints,
    width: item.width,
    grade,
  };
};

// The parser stores roads and routes separately. Merge their source positions for
// diagnostics while retaining roads-first order for routing, grading and output.
const prepareNetwork = (ctx: PreparationContext, estimate: ReturnType<typeof createRoadBudget>) => {
  const { roads, routes } = ctx.source;
  const entries: ReturnType<typeof prepareEntry>[] = [];
  let i = 0,
    j = 0;
  while (i < roads.length || j < routes.length) {
    const road = roads[i],
      route = routes[j];
    const nextRoad = road && (!route || road.span.start.offset <= route.span.start.offset);
    const entry = prepareEntry(ctx, nextRoad ? roads[i++]! : routes[j++]!);
    estimate(entry, entry.waypoints, 'waypoints');
    entries[nextRoad ? i - 1 : roads.length + j - 1] = entry;
  }
  return entries;
};

const routeNetwork = (base: PreparationContext) => {
  const { source, gridSize, cellSize, file } = base;
  const grid = { size: source.terrain.size, gridSize, cellSize };
  const estimate = createRoadBudget(grid, file);
  const resolved = createRoadBudget(grid, file);
  const entries = prepareNetwork(base, estimate);
  const ctx = { ...base, bridges: indexRoadBridges(source) };
  const columns = { ...source.terrain, gridSize };
  for (const { item } of entries)
    ctx.bridges.reserve(item, columns, file, ctx.bridges.owned(item.name));
  const routed = entries.map((entry) => {
    const path = resolveEntryPath(ctx, entry, entry.waypoints, estimate);
    resolved(entry, path.pts2d, 'resolved');
    return { ...entry, ...path };
  });
  return { ctx, routed };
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
): PreparationContext => ({
  buildingAt: indexRoadBuildings(settlements),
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

export const hasRoadNetwork = (source: WorldSourceUnit): boolean =>
  source.roads.length > 0 || source.routes.length > 0;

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
  readonly approaches: ReadonlyMap<string, ApproachConstraints>;
} => {
  const approaches = new Map<string, ApproachConstraints>();
  if (!hasRoadNetwork(source)) return { roads: [], bridgePlans: [], approaches };
  const base = buildRoadCompileCtx(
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
  const { ctx, routed } = routeNetwork(base);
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
  // Bank locks guide initial grading only. Connected decks can later raise those banks.
  const grading = { ...ctx, lockedPads: lockedPads.slice() };
  const roads = routed.map((entry) =>
    gradeSingleRoutedEntry(grading, entry, bridgePlans, approaches, lockedPads),
  );
  return { roads, bridgePlans, approaches };
};

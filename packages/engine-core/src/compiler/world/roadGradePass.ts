import { radiusBounds, WorldSpatialBins } from './spatialBins';
import type { indexRoadBridges } from './roadBridges';
import { createRoadBudget, roadProfile, roadTraits, type RoadPath } from './roadRaster';
import type { WorldSourceUnit } from '../../project/world/contract';
import { sampleAndClampPolyline } from './astar';
import { straightenBridgeDeckPoints, toDeckFootprints } from './bridgeAlign';
import { isPointOnBridgeDeck, type BridgeDeckFootprint } from './bridgeDeck';
import {
  assertCorridorGradeFeasibility,
  buildCorridorSamples,
  CorridorFeasibilityError,
  measurePostQuantizeSlope,
} from './corridor';
import { CLEARANCE_DECK, corridorLevelsAt, markCorridorClearanceCell } from './corridorClearance';
import { applyCorridorCivilGrading, buildCorridorRetainingWalls } from './corridorGrade';
import { sampleGridBilinear } from './noise';
import { prepareRoadBridgesAndBanks, type ResolvedBridgePlan } from './bridgeSynth';
import type { WorldCompiledRoad, WorldCompiledSettlement, WorldLake } from './contract';
import { indexGradeDecks, stampRoadProfileSegment, type RoadStampContext } from './roadGrade';
import type { RoadCurbProfile, RoadTileOverride } from './roadProfile';
import { ensureGentleSpans } from './roadSwitchback';
import type { Xz } from './roadWaypoints';
import { isInsideTunnelOverburden, type TunnelShortcutEdge } from './tunnelRoute';

export interface RoadWater {
  readonly riverMask: Float32Array;
  readonly waterLevel: Float32Array;
  readonly lakes?: readonly WorldLake[];
  readonly floodFloor?: Float32Array;
}

interface RoutedEntry extends RoadPath {
  readonly waypoints: readonly Xz[];
  readonly pts2d: readonly Xz[];
  readonly blocked: (index: number) => boolean;
  readonly repelled: (index: number) => boolean;
}

export interface RoadCompileCtx {
  readonly source: WorldSourceUnit;
  readonly profiles: import('./civilProfiles').CivilProfiles;
  readonly bridges: ReturnType<typeof indexRoadBridges>;
  readonly regions: ReadonlyMap<string, Xz>;
  readonly settlements: ReadonlyMap<string, WorldCompiledSettlement>;
  readonly buildings: Uint8Array;
  readonly tightBuildings: Uint8Array;
  readonly heights: Float32Array;
  readonly roadMask: Float32Array;
  readonly roadSurface: Uint8Array;
  readonly roadTiles?: Record<number, RoadTileOverride>;
  readonly curbProfile?: RoadCurbProfile;
  readonly water: RoadWater;
  readonly lockedPads: Uint8Array;
  readonly gridSize: number;
  readonly cellSize: number;
  readonly file: string;
  readonly caveTunnels: readonly TunnelShortcutEdge[];
}

export const buildRouteOpts = (
  ctx: RoadCompileCtx,
  path: RoadPath,
  waypoints: readonly Xz[],
  bridgeCount: number,
  blocked: (index: number) => boolean,
  repelled: (index: number) => boolean,
) => {
  const { item } = path;
  const { kind, routeKind, isModern, surface, surfaceIndex, grade } = roadTraits(path);
  return {
    name: item.name,
    kind,
    ...(routeKind ? { routeKind } : {}),
    ...(item.contourBias !== undefined ? { contourBias: item.contourBias } : {}),
    ...(item.gradeMode ? { gradeMode: item.gradeMode } : {}),
    ...(item.clearanceMask?.length ? { clearanceMask: item.clearanceMask } : {}),
    isModern,
    waypoints,
    width: item.width,
    maxSlope: bridgeCount > 0 ? item.maxSlope * 0.94 : item.maxSlope,
    surface,
    surfaceIndex,
    gradeTerrain: grade,
    heights: ctx.heights,
    roadMask: ctx.roadMask,
    roadSurface: ctx.roadSurface,
    riverMask: ctx.water.riverMask,
    waterLevel: ctx.water.waterLevel,
    ...(ctx.water.floodFloor ? { floodFloor: ctx.water.floodFloor } : {}),
    lockedPads: ctx.lockedPads,
    blocked,
    repelled,
    ...(ctx.caveTunnels.length > 0 ? { caveTunnels: ctx.caveTunnels } : {}),
    seaLevel: ctx.source.terrain.seaLevel,
    gridSize: ctx.gridSize,
    size: ctx.source.terrain.size,
    cellSize: ctx.cellSize,
  };
};

const buildBridgeWaterEnv = (ctx: RoadCompileCtx) => ({
  chunkSize: ctx.source.terrain.chunkSize,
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

const buildSwitchbackOpts = (ctx: RoadCompileCtx, entry: RoutedEntry) => ({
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
  blocked: entry.blocked,
  repelled: entry.repelled,
  nearOtherDeck: (x: number, z: number) => ctx.bridges.detour(entry.item.name, x, z),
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
  const { item, theme, pts2d } = entry;
  const { grade } = roadTraits(entry);
  const waterEnv = buildBridgeWaterEnv(ctx);
  const select = ctx.profiles.forRoad(theme);
  const owned = ctx.bridges.owned(item.name);
  const plans = prepareRoadBridgesAndBanks(
    owned,
    item.name,
    item.width,
    grade,
    pts2d,
    waterEnv,
    select,
  );
  ctx.bridges.reserveAligned(item, ctx.file, plans);
  const guard = {
    buildings: ctx.tightBuildings,
    gridSize: ctx.gridSize,
    size: ctx.source.terrain.size,
    cellSize: ctx.cellSize,
  };
  const straightened = straightenBridgeDeckPoints(pts2d, plans, guard);
  const alignedPts2d = !grade
    ? straightened
    : ensureGentleSpans(straightened, plans, buildSwitchbackOpts(ctx, entry));
  const finalPlans = !grade
    ? plans
    : prepareRoadBridgesAndBanks(
        owned,
        item.name,
        item.width,
        grade,
        alignedPts2d,
        waterEnv,
        select,
      );
  if (grade) ctx.bridges.reserveAligned(item, ctx.file, finalPlans);
  const deckReady =
    finalPlans.length > 0
      ? straightenBridgeDeckPoints(alignedPts2d, finalPlans, guard)
      : alignedPts2d;
  allBridges.push(...finalPlans);
  return { plans: finalPlans, alignedPts2d: deckReady };
};

const createRoadGradeScratch = (sampleCount: number, ctx: RoadCompileCtx) => ({
  charge: createRoadBudget(
    { size: ctx.source.terrain.size, gridSize: ctx.gridSize, cellSize: ctx.cellSize },
    ctx.file,
  ),
  generation: 0,
  tags: new Uint32Array(sampleCount),
  baseHeights: new Float32Array(sampleCount),
  roadDist: new Float32Array(sampleCount),
  roadSegIdx: new Int32Array(sampleCount),
  roadCoreY: new Float32Array(sampleCount),
});

type RoadGradeScratch = ReturnType<typeof createRoadGradeScratch>;

const buildRoadStampContext = (
  ctx: RoadCompileCtx,
  entry: RoutedEntry,
  opts: ReturnType<typeof buildRouteOpts>,
  decks: readonly BridgeDeckFootprint[],
  scratch: RoadGradeScratch,
): RoadStampContext => {
  if (scratch.generation === 0xffffffff) {
    scratch.tags.fill(0);
    scratch.generation = 0;
  }
  scratch.generation++;
  return {
    ...scratch,
    profile: roadProfile(entry, opts.cellSize),
    ...(entry.section ? { section: entry.section } : {}),
    roadBindings: ctx.profiles.roadBindings,
    ...(ctx.roadTiles ? { roadTiles: ctx.roadTiles } : {}),
    ...(ctx.curbProfile ? { curbProfile: ctx.curbProfile } : {}),
    ...(entry.item.clearanceMask?.length ? { clearanceTags: entry.item.clearanceMask } : {}),
    gradeTerrain: opts.gradeTerrain,
    surfaceIndex: opts.surfaceIndex,
    seaLevel: opts.seaLevel,
    heights: opts.heights,
    roadMask: opts.roadMask,
    roadSurface: opts.roadSurface,
    riverMask: opts.riverMask,
    waterLevel: opts.waterLevel,
    ...(opts.floodFloor ? { floodFloor: opts.floodFloor } : {}),
    lockedPads: opts.lockedPads,
    blocked: opts.blocked,
    ...(opts.caveTunnels?.length
      ? {
          tunnelSkip: (wx: number, wz: number) =>
            isInsideTunnelOverburden(opts.caveTunnels, wx, wz),
        }
      : {}),
    decksAt: indexGradeDecks(decks),
    gridSize: opts.gridSize,
    size: opts.size,
    cellSize: opts.cellSize,
  };
};

/** Samples/clamps road polyline elevations and 3-band grades terrain with switchback & flood-floor guards. */
const gradeRoutedPolyline = (
  ctx: RoadCompileCtx,
  entry: RoutedEntry,
  pts2d: readonly (readonly [number, number])[],
  opts: ReturnType<typeof buildRouteOpts>,
  decks: readonly BridgeDeckFootprint[],
  scratch: RoadGradeScratch | undefined,
  fixedPads: Uint8Array,
) => {
  scratch?.charge(entry, pts2d, 'resolved');
  const { points, constraints } = sampleAndClampPolyline(pts2d, opts, fixedPads);
  const stampCtx = scratch ? buildRoadStampContext(ctx, entry, opts, decks, scratch) : undefined;
  let totalLen = 0;
  if (stampCtx?.section) {
    for (let i = 1; i < points.length; i += 1) {
      const a = points[i - 1]!;
      const b = points[i]!;
      totalLen += Math.hypot(b[0] - a[0], b[2] - a[2]);
    }
  }
  let actualMaxSlope = 0;
  let alongStart = 0;
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1]!;
    const b = points[i]!;
    const ds = Math.hypot(b[0] - a[0], b[2] - a[2]);
    if (ds > 1e-4) actualMaxSlope = Math.max(actualMaxSlope, Math.abs(b[1] - a[1]) / ds);
    if (stampCtx) stampRoadProfileSegment(a, b, i, stampCtx, alongStart, totalLen);
    alongStart += ds;
  }
  return { points, actualMaxSlope, constraints };
};

// The road compile context is local to one network and does not outlive grading.
const gradeScratchByCompile = new WeakMap<RoadCompileCtx, RoadGradeScratch>();

const getRoadGradeScratch = (ctx: RoadCompileCtx) => {
  const existing = gradeScratchByCompile.get(ctx);
  if (existing) return existing;
  const scratch = createRoadGradeScratch(ctx.heights.length, ctx);
  gradeScratchByCompile.set(ctx, scratch);
  return scratch;
};

export interface ApproachConstraints {
  readonly locked: readonly boolean[];
  readonly floors: readonly number[];
}

const samplePlanDeckY = (ctx: RoadCompileCtx, plan: ResolvedBridgePlan, s: number): number => {
  const hs = plan.span * 0.5;
  const endA = sampleGridBilinear(
    ctx.heights,
    ctx.gridSize,
    ctx.source.terrain.size,
    plan.at[0] - plan.direction[0] * hs,
    plan.at[1] - plan.direction[1] * hs,
  );
  const endB = sampleGridBilinear(
    ctx.heights,
    ctx.gridSize,
    ctx.source.terrain.size,
    plan.at[0] + plan.direction[0] * hs,
    plan.at[1] + plan.direction[1] * hs,
  );
  return endA + (endB - endA) * ((s + hs) / Math.max(1e-4, plan.span));
};

const recordBridgeDeckClearance = (
  ctx: RoadCompileCtx,
  roadName: string,
  plans: readonly ResolvedBridgePlan[],
): void => {
  const half = ctx.source.terrain.size * 0.5;
  for (const plan of plans) {
    const hs = plan.span * 0.5;
    const hw = plan.width * 0.5;
    for (let s = -hs; s <= hs; s += Math.max(0.5, ctx.cellSize)) {
      for (let w = -hw; w <= hw; w += Math.max(0.5, ctx.cellSize)) {
        const wx = plan.at[0] + plan.direction[0] * s - plan.direction[1] * w;
        const wz = plan.at[1] + plan.direction[1] * s + plan.direction[0] * w;
        const gx = Math.max(0, Math.min(ctx.gridSize - 1, Math.round((wx + half) / ctx.cellSize)));
        const gz = Math.max(0, Math.min(ctx.gridSize - 1, Math.round((wz + half) / ctx.cellSize)));
        const idx = gz * ctx.gridSize + gx;
        const deckY = samplePlanDeckY(ctx, plan, s);
        const ground = corridorLevelsAt(ctx.roadMask, idx).find((l) => l.ownerId === 'ground');
        const resolvedDeckY = ground ? Math.max(deckY, ground.level) : deckY;
        markCorridorClearanceCell(
          ctx.roadMask,
          idx,
          CLEARANCE_DECK,
          resolvedDeckY,
          `bridge:${roadName}:${plan.name}`,
        );
      }
    }
  }
};

const validateRoutedGradeMode = (
  ctx: RoadCompileCtx,
  entry: RoutedEntry,
  points: readonly (readonly [number, number, number])[],
  plans: readonly ResolvedBridgePlan[],
  decks: readonly BridgeDeckFootprint[],
  rawHeights: Float32Array,
): void => {
  const gradeMode = entry.item.gradeMode;
  if (!gradeMode) return;
  if (gradeMode === 'bridge' && plans.length === 0) {
    throw new CorridorFeasibilityError(
      entry.item.name,
      'corridor.bridge.missing',
      'grade_mode = bridge requires a declared bridge span',
    );
  }
  const samples = buildCorridorSamples(points, {
    isBridgeAt: (x, z) => decks.some((d) => isPointOnBridgeDeck(d, x, z)),
  });
  const maxSpan = plans.reduce((m, p) => Math.max(m, p.span), 0);
  const minHeadroom = plans.reduce((m, p) => {
    const midY = samplePlanDeckY(ctx, p, 0);
    const rawY = sampleGridBilinear(
      rawHeights,
      ctx.gridSize,
      ctx.source.terrain.size,
      p.at[0],
      p.at[1],
    );
    return Math.min(m, midY - rawY);
  }, Infinity);
  assertCorridorGradeFeasibility({
    corridorId: entry.item.name,
    gradeMode,
    samples,
    rawElevationAt: (x, z) =>
      sampleGridBilinear(rawHeights, ctx.gridSize, ctx.source.terrain.size, x, z),
    maxSlope: entry.item.maxSlope,
    ...(entry.item.retainingThreshold !== undefined
      ? { retainingThreshold: entry.item.retainingThreshold }
      : {}),
    ...(plans.length ? { bridgeSpanM: maxSpan, bridgeHeadroomM: minHeadroom } : {}),
  });
};

const applyCorridorDampAndWalls = (
  ctx: RoadCompileCtx,
  item: RoadItem,
  base: Float32Array,
  points: readonly (readonly [number, number, number])[],
  decks: readonly BridgeDeckFootprint[],
) => {
  if ((item.noiseDamp ?? 0) <= 0) return [];
  const grid = {
    gridSize: ctx.gridSize,
    size: ctx.source.terrain.size,
    cellSize: ctx.cellSize,
  };
  const filtered = applyCorridorCivilGrading(
    base,
    grid,
    ctx.roadMask,
    [
      {
        id: item.name,
        width: item.width,
        points,
        noiseDamp: item.noiseDamp,
        ...(item.smoothRadius !== undefined ? { smoothRadius: item.smoothRadius } : {}),
        ...(item.falloffRadius !== undefined ? { falloffRadius: item.falloffRadius } : {}),
        ...(item.retainingThreshold !== undefined
          ? { retainingThreshold: item.retainingThreshold }
          : {}),
        ...(item.edgeBlend !== undefined ? { edgeBlend: item.edgeBlend } : {}),
      },
    ],
    {
      isExcluded: (idx) =>
        Boolean(ctx.lockedPads[idx]) ||
        ctx.water.riverMask[idx]! > 0.25 ||
        ctx.water.waterLevel[idx]! >= ctx.heights[idx]! - 0.1,
    },
  );
  for (let i = 0; i < filtered.touched.length; i += 1) {
    if (filtered.touched[i]) ctx.heights[i] = filtered.heights[i]!;
  }
  return buildCorridorRetainingWalls(
    filtered,
    grid,
    decks.length ? (wx, wz) => decks.some((d) => isPointOnBridgeDeck(d, wx, wz)) : undefined,
  );
};

/** Grades a routed road or trail entry along its bridge-aligned and switchback-adjusted path. */
export const gradeSingleRoutedEntry = (
  ctx: RoadCompileCtx,
  entry: RoutedEntry,
  allBridges: ResolvedBridgePlan[],
  approaches: Map<string, ApproachConstraints>,
  fixedPads = ctx.lockedPads,
): WorldCompiledRoad => {
  const { item, waypoints, section } = entry;
  const { kind, routeKind, surface } = roadTraits(entry);
  const { plans, alignedPts2d } = alignEntryBridgesAndSwitchbacks(ctx, entry, allBridges);
  const decks = toDeckFootprints(plans);
  const opts = buildRouteOpts(ctx, entry, waypoints, plans.length, entry.blocked, entry.repelled);
  const preGrade =
    item.gradeMode || (item.noiseDamp ?? 0) > 0 ? Float32Array.from(ctx.heights) : undefined;
  const graded = gradeRoutedPolyline(
    ctx,
    entry,
    alignedPts2d,
    opts,
    decks,
    opts.gradeTerrain ? getRoadGradeScratch(ctx) : undefined,
    fixedPads,
  );
  if (preGrade) validateRoutedGradeMode(ctx, entry, graded.points, plans, decks, preGrade);
  if (plans.length) {
    recordBridgeDeckClearance(ctx, item.name, plans);
    approaches.set(item.name, graded.constraints);
  }
  const actualMaxSlope = Math.max(
    graded.actualMaxSlope,
    measurePostQuantizeSlope(
      buildCorridorSamples(graded.points, {
        isBridgeAt: (x, z) => decks.some((d) => isPointOnBridgeDeck(d, x, z)),
      }),
      (x, z) =>
        Math.round(sampleGridBilinear(ctx.heights, ctx.gridSize, ctx.source.terrain.size, x, z)),
    ),
  );
  const retainingWalls = applyCorridorDampAndWalls(
    ctx,
    item,
    preGrade ?? ctx.heights,
    graded.points,
    decks,
  );
  return {
    name: item.name,
    kind,
    ...(routeKind ? { routeKind } : {}),
    surface,
    ...(section ? { profile: section } : {}),
    width: item.width,
    maxSlopeLimit: item.maxSlope,
    actualMaxSlope,
    points: graded.points,
    ...(retainingWalls.length ? { retainingWalls } : {}),
  };
};

export type RoadItem = RoadPath['item'];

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

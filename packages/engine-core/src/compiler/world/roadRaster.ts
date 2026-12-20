import { WORLD_ROAD_MAX_RASTER_CELLS } from '../../project/world/limits';
import { failWorldLayout } from '../../project/world/parseSpec';
import { createRoadProfile, gradeBounds, resolveRoadProfileKind } from './roadGrade';
import { assertResolvedRoadSurface, type ResolvedRoadProfile } from './roadProfile';
import type { WorldSourceUnit } from '../../project/world/contract';
import type { SettlementTheme } from './contract';
import type { Xz } from './roadWaypoints';
import { roadSegmentCount } from './roadSpline';
import { surfaceIndexOf } from './roadSurface';
import type { WorldXzBounds } from './spatialBins';

export const roadSlabReach = (width: number) => width * 0.5 + 1.4;
export const slabBounds = (
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  reach: number,
  size: number,
) => {
  const half = size * 0.5;
  const loBound = Math.ceil(-half) + 1;
  const hiBound = Math.floor(half) - 2;
  const minX = Math.max(loBound, Math.floor(Math.min(a[0], b[0]) - reach));
  const maxX = Math.min(hiBound, Math.ceil(Math.max(a[0], b[0]) + reach));
  const minZ = Math.max(loBound, Math.floor(Math.min(a[2], b[2]) - reach));
  const maxZ = Math.min(hiBound, Math.ceil(Math.max(a[2], b[2]) + reach));
  return { minX, maxX, minZ, maxZ };
};

export interface RoadPath {
  readonly item: WorldSourceUnit['roads'][number] | WorldSourceUnit['routes'][number];
  readonly theme: SettlementTheme | undefined;
  readonly section?: ResolvedRoadProfile;
}

export const roadTraits = ({ item, theme, section }: RoadPath) => {
  const surface = assertResolvedRoadSurface(item);
  return {
    kind: 'kind' in item ? ('route' as const) : ('road' as const),
    routeKind: 'kind' in item ? item.kind : undefined,
    grade: !('kind' in item && item.kind === 'ferry'),
    isModern: theme?.features.paved_approaches,
    surface,
    surfaceIndex: section ? section.code : surfaceIndexOf(surface),
  };
};

type Point = readonly [number, number, number];

const area = (b: WorldXzBounds) =>
  Math.max(0, b.maxX - b.minX + 1) * Math.max(0, b.maxZ - b.minZ + 1);

export const roadProfile = (
  path: RoadPath,
  cellSize: number,
): ReturnType<typeof createRoadProfile> => {
  const { kind, routeKind, isModern, surfaceIndex } = roadTraits(path);
  return createRoadProfile(
    resolveRoadProfileKind(kind, routeKind, isModern, surfaceIndex),
    path.item.width,
    cellSize,
    path.section,
  );
};

interface Grid {
  readonly size: number;
  readonly cellSize: number;
  readonly gridSize: number;
}

const segmentCost = (a: Point, b: Point, grid: Parameters<typeof gradeBounds>[2], reach: number) =>
  area(gradeBounds(a, b, grid)) + area(slabBounds(a, b, reach, grid.size));

const stepPoint = ([x, z]: Xz, [bx, bz]: Xz, t: number): Point =>
  t === 1 ? [bx, 0, bz] : [x + (bx - x) * t, 0, z + (bz - z) * t];

type RoadStage = 'waypoints' | 'resolved';
const visitRoadCosts = (
  grid: Grid,
  path: RoadPath,
  points: readonly Xz[],
  stage: RoadStage,
  charge: (cost: number) => void,
) => {
  const stamp = { ...grid, profile: roadProfile(path, grid.cellSize) };
  const reach = roadSlabReach(path.item.width);
  for (let i = 1; i < points.length; i++) {
    const [x, z] = points[i - 1]!;
    const [bx, bz] = points[i]!;
    const count =
      stage === 'waypoints' ? roadSegmentCount(Math.hypot(bx - x, bz - z), grid.cellSize) : 1;
    let a: Point = [x, 0, z];
    for (let step = 1; step <= count; step++) {
      const b = stepPoint(points[i - 1]!, points[i]!, step / count);
      charge(segmentCost(a, b, stamp, reach));
      a = b;
    }
  }
};

/** Estimate straight legs at spline spacing before A*. Each resolved pass independently
 * charges the actual clipped rectangles, including visits to previously covered cells. */
export const createRoadBudget = (grid: Grid, file: string) => {
  let remaining = WORLD_ROAD_MAX_RASTER_CELLS;
  const estimates = new Map<RoadPath['item'], number>();
  const charge = (path: RoadPath, cost: number) => {
    remaining -= cost;
    if (remaining < 0)
      failWorldLayout(
        file,
        path.item.span,
        `at most ${WORLD_ROAD_MAX_RASTER_CELLS} cumulative road raster cells per world`,
        path.item.name,
      );
  };
  return (path: RoadPath, points: readonly Xz[], stage: RoadStage) => {
    if (!roadTraits(path).grade) return;
    // An adjusted path replaces its reservation. Resolved visits are always additive.
    if (stage === 'waypoints') remaining += estimates.get(path.item) ?? 0;
    const before = remaining;
    visitRoadCosts(grid, path, points, stage, (cost) => charge(path, cost));
    if (stage === 'waypoints') estimates.set(path.item, before - remaining);
  };
};

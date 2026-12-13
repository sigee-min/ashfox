import type { WorldCompiledCave, WorldCompiledRoad, WorldCompiledSettlement } from './contract';
import {
  distToPlacementBox,
  isPointInPlacement,
  placementBounds,
  type PlacementBox,
} from './footprint';
import { laneSegmentDistance, maskBox } from './landUse';
import { growPlacementBox, pathHalfClearance } from './siteGeometry';
import { radiusBounds, WorldBoundsIndex } from './spatialBins';
import { expandBounds, segmentBounds } from './village/clearance';
import type { WorldScatterAvoid } from '../../project/world/contract';

// Keep touching candidates despite roundoff in rotated or translated bounds.
const EDGE_PAD = 1e-9;

type Point = WorldCompiledRoad['points'][number];
interface RoadSegment {
  readonly road: WorldCompiledRoad;
  readonly a: Point;
  readonly b: Point;
  readonly margin: number;
}

const roadsBySource = new WeakMap<readonly WorldCompiledRoad[], WorldBoundsIndex<RoadSegment>>();

/** Share the original endpoints across scatter and street crown checks, including repeated points. */
export const roadClearanceIndex = (roads: readonly WorldCompiledRoad[]) => {
  const cached = roadsBySource.get(roads);
  if (cached) return cached;
  const index = new WorldBoundsIndex<RoadSegment>();
  for (const road of roads) {
    const margin = road.width * 0.5 + 1.5;
    const reach = Math.max(margin, pathHalfClearance(road.width)) + EDGE_PAD;
    for (let i = road.points.length === 1 ? 0 : 1; i < road.points.length; i++) {
      const a = road.points[Math.max(0, i - 1)]!;
      const b = road.points[i]!;
      index.add(expandBounds(segmentBounds([a[0], a[2]], [b[0], b[2]]), reach), {
        road,
        a,
        b,
        margin,
      });
    }
  }
  roadsBySource.set(roads, index);
  return index;
};

type Contains = (x: number, z: number) => boolean;
const indexSettlements = (settlements: readonly WorldCompiledSettlement[]) => {
  const sites = new WorldBoundsIndex<Contains>();
  const buildings = new WorldBoundsIndex<PlacementBox>();
  for (const site of settlements) {
    const [cx, cz] = site.at;
    const reach = site.safeZone + 1.5;
    sites.add(
      radiusBounds(cx, cz, reach + EDGE_PAD),
      (x, z) => Math.hypot(x - cx, z - cz) <= reach,
    );
    for (const mask of site.village?.exclusionMasks ?? []) {
      const box = maskBox(mask);
      sites.add(placementBounds(growPlacementBox(box, 1 + EDGE_PAD)), (x, z) =>
        isPointInPlacement(box, x, z, 1),
      );
    }
    for (const box of site.placements) buildings.add(placementBounds(box), box);
  }
  return { sites, buildings };
};

// A finite authored scale can overflow when converted to a crown radius.
const near = (x: number, z: number, radius: number) =>
  radiusBounds(x, z, Math.min(Number.MAX_VALUE, radius + EDGE_PAD));

const avoidedPath = (
  paths: WorldBoundsIndex<RoadSegment>,
  x: number,
  z: number,
  avoid: readonly WorldScatterAvoid[],
): 'roads' | 'routes' | null => {
  const checkRoad = avoid.includes('roads');
  const checkRoute = avoid.includes('routes');
  if (!checkRoad && !checkRoute) return null;
  for (const {
    value: { road, a, b, margin },
  } of paths.query(radiusBounds(x, z, 0))) {
    if (
      ((checkRoad && road.kind === 'road') || (checkRoute && road.kind === 'route')) &&
      laneSegmentDistance(x, z, a, b) <= margin
    )
      return road.kind === 'road' ? 'roads' : 'routes';
  }
  return null;
};

export const createScatterGeometry = (
  settlements: readonly WorldCompiledSettlement[],
  roads: readonly WorldCompiledRoad[],
  caves: readonly WorldCompiledCave[],
) => {
  const { sites, buildings } = indexSettlements(settlements);
  const paths = roadClearanceIndex(roads);
  const openings = new WorldBoundsIndex<WorldCompiledCave['openings'][number]>();
  for (const cave of caves) {
    for (const op of cave.openings)
      openings.add(radiusBounds(op.position[0], op.position[2], op.radius), op);
  }
  return {
    hitsOpening: (x: number, z: number, r: number) =>
      openings
        .query(near(x, z, r + 2.2))
        .some(
          ({ value: op }) =>
            Math.hypot(x - op.position[0], z - op.position[2]) <= op.radius + r + 2.2,
        ),
    hitsBuilding: (x: number, z: number, r: number) =>
      buildings
        .query(near(x, z, r + 0.75))
        .some(({ value }) => distToPlacementBox(value, x, z) < r + 0.75),
    hitsSettlement: (x: number, z: number) =>
      sites.query(radiusBounds(x, z, 0)).some(({ value }) => value(x, z)),
    avoidedPath: (x: number, z: number, avoid: readonly WorldScatterAvoid[]) =>
      avoidedPath(paths, x, z, avoid),
  };
};

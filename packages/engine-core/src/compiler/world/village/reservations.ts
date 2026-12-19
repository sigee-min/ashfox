import { emptyGrowth, type Growth } from '../growth';
import type { WorldSourceUnit } from '../../../project/world/contract';
import {
  distToPlacementBox,
  placementBounds,
  placementsOverlap,
  type PlacementBox,
} from '../footprint';
import { WorldReachTieredBins, type WorldXzBounds } from '../spatialBins';
import type { GameplayAnchor, Xz } from './contract';
import { type FixtureCatalog } from './propCatalog';
import { streetObstacleShape } from './streetTreeObstacles';

const GENERIC_POI_RADIUS_M = 1.5;
const anchorsBySource = new WeakMap<
  WorldSourceUnit,
  { growth: Growth; fixtures: FixtureCatalog; anchors: readonly GameplayAnchor[] }
>();
const indices = new WeakMap<readonly GameplayAnchor[], WorldReachTieredBins<GameplayAnchor>>();

const point = (at: Xz, radius: number): GameplayAnchor => ({
  kind: 'point',
  at,
  radius,
});

/** POI elevation is sampled after planning. All horizontal transforms are already final. */
export const collectGameplayAnchors = (
  source: WorldSourceUnit,
  fixtures: FixtureCatalog = {},
  growth: Growth = emptyGrowth,
): readonly GameplayAnchor[] => {
  const cached = anchorsBySource.get(source);
  if (cached?.fixtures === fixtures && cached.growth === growth) return cached.anchors;
  const anchors = [
    ...source.pois.flatMap((p) => {
      const shape = streetObstacleShape(
        {
          asset: p.asset,
          position: p.at,
          scale: p.scale,
          facingDeg: p.facingDeg,
        },
        fixtures,
        growth,
      );
      // A small fixture still needs the original gameplay approach space.
      const approach = point([p.at[0], p.at[2]], GENERIC_POI_RADIUS_M);
      if (!shape) return [approach];
      return shape.kind === 'fixture' ? [approach, shape] : [shape];
    }),
    ...source.caves.map((c) => point([c.entrance[0], c.entrance[2]], c.radius + 2)),
    ...source.landmarks.map((l) => point([l.at[0], l.at[2]], 3)),
  ];
  anchorsBySource.set(source, { fixtures, anchors, growth });
  return anchors;
};

const reach = (box: PlacementBox) => Math.hypot(...box.footprint) / 2;

type ReservationIndex = Pick<
  WorldReachTieredBins<GameplayAnchor>,
  'someNear' | 'spansFrom' | 'queryTier'
>;

export const reservationIndex = (anchors: readonly GameplayAnchor[]): ReservationIndex => {
  const cached = indices.get(anchors);
  if (cached) return cached;
  const bins = new WorldReachTieredBins<GameplayAnchor>(16);
  for (const a of anchors) {
    if (a.kind === 'fixture') bins.add(a.box.position[0], a.box.position[2], reach(a.box), a);
    else bins.add(...a.at, a.kind === 'crownPit' ? reach(a.crown) : a.radius, a);
  }
  indices.set(anchors, bins);
  return bins;
};

export const hitsGameplayAnchor = (
  anchors: readonly GameplayAnchor[],
  box: PlacementBox,
): boolean =>
  reservationIndex(anchors).someNear(box.position[0], box.position[2], reach(box), (a) => {
    if (a.kind === 'crownPit') return placementsOverlap(a.crown, box);
    if (a.kind === 'fixture') return placementsOverlap(a.box, box);
    return distToPlacementBox(box, ...a.at) < a.radius;
  });

const protectedAnchorBox = (a: GameplayAnchor): PlacementBox => {
  if (a.kind === 'crownPit') return a.pit;
  if (a.kind === 'fixture') return a.box;
  const span = (a.kind === 'point' ? a.radius : GENERIC_POI_RADIUS_M) * 2;
  return {
    position: [a.at[0], 0, a.at[1]],
    facingDeg: 0,
    footprint: [span, span],
  };
};

/** Query by reach so even oversized authored fixtures occupy a single bin each. */
export const queryReservations = (
  index: ReservationIndex,
  bounds: WorldXzBounds,
): readonly GameplayAnchor[] => {
  const result: GameplayAnchor[] = [];
  const scale = Math.max(
    Math.abs(bounds.minX),
    Math.abs(bounds.maxX),
    Math.abs(bounds.minZ),
    Math.abs(bounds.maxZ),
  );
  for (const span of index.spansFrom(0)) {
    const pad = (span + scale * Number.EPSILON) * (1 + Number.EPSILON);
    for (const a of index.queryTier(span, {
      minX: bounds.minX - pad,
      maxX: bounds.maxX + pad,
      minZ: bounds.minZ - pad,
      maxZ: bounds.maxZ + pad,
    })) {
      result.push(a);
    }
  }
  return result;
};

export const nearbyProtectedBoxes = (
  index: ReservationIndex,
  box: PlacementBox,
): readonly PlacementBox[] =>
  queryReservations(index, placementBounds(box)).map(protectedAnchorBox);

import { distSegmentToPlacementBox, placementBounds, type PlacementBox } from '../footprint';
import { growPlacementBox } from '../siteGeometry';
import { WorldBoundsIndex } from '../spatialBins';
import type { StreetEdge, Xz } from './contract';

interface ClearanceSegment {
  readonly a: Xz;
  readonly b: Xz;
  readonly halfClear: number;
  readonly owners: readonly string[];
}

/** A square margin in the building frame can project by sqrt(2) on a world axis. */
export class ClearanceIndex {
  private readonly segments = new WorldBoundsIndex<ClearanceSegment>();

  add(segment: ClearanceSegment): void {
    const { a, b, halfClear } = segment;
    const pad = halfClear * Math.SQRT2;
    this.segments.add(
      {
        minX: Math.min(a[0], b[0]) - pad,
        maxX: Math.max(a[0], b[0]) + pad,
        minZ: Math.min(a[1], b[1]) - pad,
        maxZ: Math.max(a[1], b[1]) + pad,
      },
      segment,
    );
  }

  hits(box: PlacementBox, extra = 0, excludeOwner?: string): boolean {
    const bounds = placementBounds(extra ? growPlacementBox(box, extra) : box);
    return this.segments.query(bounds).some(({ value: s }) => {
      if (excludeOwner !== undefined && s.owners.includes(excludeOwner)) return false;
      return distSegmentToPlacementBox(growPlacementBox(box, s.halfClear + extra), s.a, s.b) === 0;
    });
  }
}

const streets = new WeakMap<readonly StreetEdge[], { index: ClearanceIndex; count: number }>();

/** Side streets only append edges to the same graph during a placement pass. */
export const boxHitsStreet = (
  box: PlacementBox,
  edges: readonly StreetEdge[],
  extra = 0.15,
): boolean => {
  let state = streets.get(edges);
  if (!state) {
    state = { index: new ClearanceIndex(), count: 0 };
    streets.set(edges, state);
  }
  while (state.count < edges.length) {
    const edge = edges[state.count++]!;
    const halfClear = edge.width / 2;
    const start = edge.points.length === 1 ? 0 : 1;
    for (let i = start; i < edge.points.length; i++) {
      const b = edge.points[i]!;
      state.index.add({ a: edge.points[i - 1] ?? b, b, halfClear, owners: [] });
    }
  }
  return state.index.hits(box, extra);
};

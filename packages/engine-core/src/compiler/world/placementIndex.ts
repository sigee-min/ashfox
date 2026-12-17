import { isPointInPlacement, placementBounds, type PlacementBox } from './footprint';
import { growPlacementBox } from './siteGeometry';
import { radiusBounds, WorldBoundsIndex } from './spatialBins';

/** Preserve source order across bin sizes. Pad locally before rotating, allowing
 * for rounding at inclusive edges only in the broad phase. */
export const indexPlacementBounds = <T extends { readonly placement: PlacementBox }>(
  entries: Iterable<T>,
  margin: number,
) => {
  const index = new WorldBoundsIndex<T>();
  for (const entry of entries) {
    const box = growPlacementBox(entry.placement, margin + 1e-9);
    index.add(placementBounds(box), entry);
  }
  return index.query.bind(index);
};

export const indexPlacements = <T extends { readonly placement: PlacementBox }>(
  entries: Iterable<T>,
  margin: number,
) => {
  const query = indexPlacementBounds(entries, margin);
  return (x: number, z: number): T | undefined => {
    for (const { value } of query(radiusBounds(x, z, 0))) {
      if (isPointInPlacement(value.placement, x, z, margin)) return value;
    }
    return undefined;
  };
};

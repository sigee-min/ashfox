/**
 * A street with a waterfront builds the land to the water out as its quay. A line runs from a way
 * cell in one cardinal direction; it becomes quay if it meets the water within the reach of the
 * class without crossing another way, and the ground on it neither stands over the way nor steps
 * more steeply than ground that is built on.
 */
import type { CardinalDir } from '../access';
import { gridIndex, inGrid } from './grid';
import type { Cell2, StreetClass, UsableGrid } from './types';

export const toWater = (
  grid: UsableGrid,
  from: Cell2 & { readonly y: number },
  { dx, dz }: CardinalDir,
  { reach, steep }: NonNullable<StreetClass['waterfront']>,
  isWay: (x: number, z: number) => boolean,
): readonly Cell2[] | null => {
  const land: Cell2[] = [];
  let under: number | undefined;
  for (let k = 1; k <= reach; k += 1) {
    const [x, z] = [from.x + dx * k, from.z + dz * k];
    if (!inGrid(grid, x, z)) return null;
    // The way's own width comes first; a way further on has the shore for itself.
    if (isWay(x, z)) {
      if (land.length > 0) return null;
      continue;
    }
    const at = gridIndex(grid, x, z);
    if (grid.water[at] !== 0) return land;
    const height = grid.heightTicks[at]!;
    if (height > from.y || Math.abs(height - (under ?? height)) > steep) return null;
    under = height;
    land.push({ x, z });
  }
  return null;
};

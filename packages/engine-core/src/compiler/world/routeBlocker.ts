import { type RoadPath } from './roadRaster';
import { radiusBounds, WorldSpatialBins } from './spatialBins';
import { type RoadCompileCtx } from './roadGradePass';
import { type Xz } from './roadWaypoints';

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

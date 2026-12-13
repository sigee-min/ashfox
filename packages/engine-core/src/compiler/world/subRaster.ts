import type { WorldCaveSpec } from '../../project/world/contract';
import { WORLD_CAVE_MAX_RASTER_CELLS } from '../../project/world/limits';
import { failWorldBounds } from '../../project/world/parseSpec';
import type { WorldSubterraneanSocket } from './contract';
import { branchRadius, portalSocket } from './subPortals';

type Point = readonly [number, number, number];

export const apronRadius = (radius: number) => radius + 2.2;

export const rasterBounds = (
  point: Point,
  radius: number,
  gridSize: number,
  size: number,
  cellSize: number,
) => {
  const x = Math.round((point[0] + size * 0.5) / cellSize);
  const z = Math.round((point[2] + size * 0.5) / cellSize);
  const reach = Math.min(gridSize, Math.max(1, Math.ceil(radius / cellSize)));
  return {
    minX: Math.max(0, x - reach),
    maxX: Math.min(gridSize - 1, x + reach),
    minZ: Math.max(0, z - reach),
    maxZ: Math.min(gridSize - 1, z + reach),
  };
};

const createReservation = (gridSize: number, size: number, cellSize: number) => {
  let remaining = WORLD_CAVE_MAX_RASTER_CELLS;
  return (spec: WorldCaveSpec, point: Point, radius: number, label: string, span = spec.span) => {
    const { minX, maxX, minZ, maxZ } = rasterBounds(point, radius, gridSize, size, cellSize);
    const count = Math.max(0, maxX - minX + 1) * Math.max(0, maxZ - minZ + 1);
    if (!(count <= remaining)) {
      return failWorldBounds(
        spec.file,
        span,
        `at most ${WORLD_CAVE_MAX_RASTER_CELLS} cumulative cave raster cells per world`,
        `cave ${spec.name} ${label} needs ${count} cells with ${remaining} remaining`,
      );
    }
    remaining -= count;
  };
};

// Docking can move a footprint. Only Y depends on earlier staged terrain edits.
export const reserveCaveRaster = (
  caves: readonly WorldCaveSpec[],
  sockets: readonly WorldSubterraneanSocket[],
  gridSize: number,
  size: number,
  cellSize: number,
): void => {
  const reserve = createReservation(gridSize, size, cellSize);
  const dock = (p: Point) => portalSocket(p, sockets)?.position ?? p;
  for (const spec of caves) {
    reserve(spec, dock(spec.entrance), apronRadius(spec.radius), 'entrance');
    if (spec.exit) reserve(spec, dock(spec.exit), apronRadius(spec.radius), 'exit');
    for (const br of spec.branches) {
      if (br.exit)
        reserve(
          spec,
          dock(br.exit),
          apronRadius(branchRadius(spec, br)),
          `branch ${br.id}`,
          br.span,
        );
    }
    for (const ch of spec.chambers) {
      if (ch.skylight > 0) reserve(spec, ch.at, ch.skylight, `skylight ${ch.id}`);
    }
  }
};

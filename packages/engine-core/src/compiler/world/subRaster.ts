import type { WorldCaveSpec } from '../../project/world/contract';
import { WORLD_CAVE_MAX_RASTER_CELLS } from '../../project/world/limits';
import { failWorldBounds } from '../../project/world/parseSpec';
import type { WorldSubterraneanSocket } from './contract';
import { WorldSpatialBins } from './spatialBins';
import { conservativeAround } from './subCoverage';
import { branchRadius } from './subPortals';

type Point = readonly [number, number, number];

export const APRON_INSET = 0.6;
export const APRON_BLEND = 1.6;
const DOCK_RADIUS = 6;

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
    const bounds = rasterBounds(point, radius, gridSize, size, cellSize);
    const { minX, maxX, minZ, maxZ } = bounds;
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
    return bounds;
  };
};

// Docking can move a footprint. Only Y depends on earlier staged terrain edits.
export const reserveCaveRaster = (
  caves: readonly WorldCaveSpec[],
  sockets: Iterable<WorldSubterraneanSocket>,
  gridSize: number,
  size: number,
  cellSize: number,
) => {
  if (!caves.length) return [];
  const bins = new WorldSpatialBins<WorldSubterraneanSocket>(DOCK_RADIUS);
  for (const socket of sockets) bins.addPoint(socket.position[0], socket.position[2], socket);
  const reserve = createReservation(gridSize, size, cellSize);
  return caves.map((spec) => {
    const portals: { readonly bounds: ReturnType<typeof rasterBounds>; readonly reach: number }[] =
      [];
    const portal = (point: Point, radius: number, label: string, span = spec.span) => {
      const [x, , z] = point;
      const socket = bins.findFirst(
        conservativeAround(x, z, DOCK_RADIUS),
        (sk) => Math.hypot(x - sk.position[0], z - sk.position[2]) <= DOCK_RADIUS,
      );
      const reach = radius + (APRON_INSET + APRON_BLEND);
      const bounds = reserve(spec, socket?.position ?? point, reach, label, span);
      portals.push({ bounds, reach });
      return socket;
    };
    const entrance = portal(spec.entrance, spec.radius, 'entrance');
    const exit = spec.exit && portal(spec.exit, spec.radius, 'exit');
    const branches = spec.branches.map(
      (br) => br.exit && portal(br.exit, branchRadius(spec, br), `branch ${br.id}`, br.span),
    );
    const shafts: { readonly index: number; readonly bounds: ReturnType<typeof rasterBounds> }[] =
      [];
    spec.chambers.forEach((ch, index) => {
      if (ch.skylight > 0)
        shafts.push({ index, bounds: reserve(spec, ch.at, ch.skylight, `skylight ${ch.id}`) });
    });
    return { entrance, exit, branches, portals, shafts };
  });
};
export type CaveRaster = ReturnType<typeof reserveCaveRaster>[number];

/**
 * The room a prop or actor takes, measured from its source: the footprint is what stands on the
 * ground, the crown is what reaches beyond it higher up. A source is placed with the base of its
 * bounds centred in the footprint, turned so that its forward points along the facing.
 */
import { measureModelParts } from '../../../model/collider';
import type { CardinalDir } from '../access';
import type { Waterline } from '../frontage';
import type { ObjectSource, StructureShapeGrid } from './types';

/** Height above the lowest point, in blocks, that still counts as standing on the ground. */
const BASE_HEIGHT = 1;
/** Overhang in blocks that is a detail of the thing and not a crown. */
const DETAIL = 0.25;

export interface ObjectSize {
  readonly sizeX: number;
  readonly sizeZ: number;
  readonly heightTicks: number;
  /** Below the source origin; what a floating thing needs under the water line. */
  readonly draftTicks: number;
  readonly crown: number;
  /** Half of the larger side of the whole bounds; what a flying thing sweeps to each side. */
  readonly reach: number;
  /** The forward of the source runs along X, so it is turned by a quarter against Z. */
  readonly forwardX: boolean;
}

type Point = readonly [number, number, number];

const span = (points: readonly Point[], axis: 0 | 1 | 2) => {
  let low = Infinity;
  let high = -Infinity;
  for (const point of points) {
    low = Math.min(low, point[axis]);
    high = Math.max(high, point[axis]);
  }
  return { low, high, size: Math.max(1, Math.ceil(high - low - 1e-6)) };
};

/** Every filled cell, by two opposite corners of its floor and two of its ceiling. */
const gridSolids = (grid: StructureShapeGrid): Point[][] => {
  const [sizeX, sizeY, sizeZ] = grid.size;
  const solids: Point[][] = [];
  for (let index = 0; index < sizeX * sizeY * sizeZ; index += 1) {
    if (grid.voxels[index]! <= 0) continue;
    const x = index % sizeX;
    const z = Math.floor(index / sizeX) % sizeZ;
    const y = Math.floor(index / (sizeX * sizeZ)) + (grid.originY ?? 0);
    solids.push([
      [x, y, z],
      [x + 1, y, z + 1],
      [x, y + 1, z],
      [x + 1, y + 1, z + 1],
    ]);
  }
  return solids;
};

/** The corners of every filled cell or model part, one list per cell or part. */
const solidsOf = (source: ObjectSource, blockMeters: number): readonly (readonly Point[])[] =>
  'voxels' in source
    ? gridSolids(source)
    : measureModelParts(source.scene).map((part) =>
        part.vertices.map(([x, y, z]): Point => [
          x / blockMeters,
          y / blockMeters,
          z / blockMeters,
        ]),
      );

/** A grid looks south, like a structure to its street; a model says where it looks. */
const forwardOf = (source: ObjectSource): CardinalDir => {
  if ('voxels' in source) return { dx: 0, dz: 1 };
  if (source.forward === 'east') return { dx: 1, dz: 0 };
  if (source.forward === 'west') return { dx: -1, dz: 0 };
  return { dx: 0, dz: source.forward === 'south' ? 1 : -1 };
};

export const measureObject = (source: ObjectSource, blockMeters: number): ObjectSize => {
  const points = solidsOf(source, blockMeters).flat();
  const forwardX = forwardOf(source).dx !== 0;
  if (points.length === 0) {
    const empty = { sizeX: 1, sizeZ: 1, heightTicks: 2, draftTicks: 0, crown: 0, reach: 1 };
    return { ...empty, forwardX };
  }
  const height = span(points, 1);
  const base = points.filter((point) => point[1] < height.low + BASE_HEIGHT - 1e-6);
  const baseX = span(base, 0);
  const baseZ = span(base, 2);
  const allX = span(points, 0);
  const allZ = span(points, 2);
  const beyond = (base: ReturnType<typeof span>, all: ReturnType<typeof span>) => {
    const middle = (base.low + base.high) / 2;
    return Math.max(middle - all.low, all.high - middle) - base.size / 2;
  };
  const overhang = Math.max(beyond(baseX, allX), beyond(baseZ, allZ));
  return {
    sizeX: baseX.size,
    sizeZ: baseZ.size,
    heightTicks: Math.ceil(2 * (height.high - height.low) - 1e-6),
    draftTicks: Math.max(0, Math.ceil(-2 * height.low - 1e-6)),
    crown: Math.max(0, Math.ceil(overhang - DETAIL)),
    reach: Math.ceil(Math.max(allX.size, allZ.size) / 2),
    forwardX,
  };
};

/** The footprint sides of a source that looks along `facing`. */
export const turned = (size: ObjectSize, facing: CardinalDir): ObjectSize =>
  (facing.dx !== 0) === size.forwardX ? size : { ...size, sizeX: size.sizeZ, sizeZ: size.sizeX };

/** The hull of a thing on water: the envelope of all its parts, overhangs included. */
export interface Hull {
  readonly sizeX: number;
  readonly sizeZ: number;
  readonly forward: CardinalDir;
  /** What reaches under the water line, y = 0 of the source; empty with a draft of 0. */
  readonly waterline: Waterline;
}

/** Lowest and highest corner of a filled cell or model part, in blocks. */
type Box = readonly [Point, Point];

const SLACK = 1e-6;

/** Boxes touch when they overlap or share part of a face; an edge or a corner holds nothing. */
const touching = (a: Box, b: Box): boolean => {
  let faces = 0;
  for (let axis = 0; axis < 3; axis += 1) {
    const overlap = Math.min(a[1][axis]!, b[1][axis]!) - Math.max(a[0][axis]!, b[0][axis]!);
    if (overlap < -SLACK) return false;
    if (overlap <= SLACK) faces += 1;
  }
  return faces <= 1;
};

const inOnePiece = (boxes: readonly Box[]): boolean => {
  const sorted = [...boxes].sort((a, b) => a[0][0] - b[0][0]);
  const root = sorted.map((_, at) => at);
  const find = (at: number): number => (root[at] === at ? at : (root[at] = find(root[at]!)));
  for (const [at, box] of sorted.entries()) {
    for (let next = at + 1; next < sorted.length; next += 1) {
      if (sorted[next]![0][0] > box[1][0] + SLACK) break;
      if (touching(box, sorted[next]!)) root[find(next)] = find(at);
    }
  }
  return root.every((_, at) => find(at) === find(0));
};

const boxOf = (points: readonly Point[]): Box => {
  const [x, y, z] = [span(points, 0), span(points, 1), span(points, 2)];
  return [
    [x.low, y.low, z.low],
    [x.high, y.high, z.high],
  ];
};

/** The cells of what lies under y = 0, counted from a corner, and how deep it reaches. */
const waterlineOf = (boxes: readonly Box[], fromX: number, fromZ: number): Waterline => {
  const under = boxes.filter(([low]) => low[1] < -SLACK).flat();
  if (under.length === 0) return { minX: 0, minZ: 0, sizeX: 0, sizeZ: 0, draftTicks: 0 };
  const cellsUnder = (axis: 0 | 2, from: number): readonly [number, number] => {
    const { low, high } = span(under, axis);
    const first = Math.floor(low - from + SLACK);
    return [first, Math.ceil(high - from - SLACK) - first];
  };
  const [minX, sizeX] = cellsUnder(0, fromX);
  const [minZ, sizeZ] = cellsUnder(2, fromZ);
  const draftTicks = Math.ceil(-2 * span(under, 1).low - SLACK);
  return { minX, minZ, sizeX, sizeZ, draftTicks };
};

/** The waterline of a structure, whose footprint counts from its grid cell (0, 0). */
export const gridWaterline = (grid: StructureShapeGrid): Waterline =>
  waterlineOf(gridSolids(grid).map(boxOf), 0, 0);

/** The hull of a source, or why it cannot stand on water. */
export const measureHull = (source: ObjectSource, blockMeters: number): Hull | string => {
  const boxes = solidsOf(source, blockMeters).map(boxOf);
  if (boxes.length === 0) return 'it has no geometry';
  if (!inOnePiece(boxes)) return 'some of its parts touch nothing';
  const corners = boxes.flat();
  const [x, y, z] = [span(corners, 0), span(corners, 1), span(corners, 2)];
  if (y.low > DETAIL) return 'all of it is above the water line';
  const waterline = waterlineOf(boxes, x.low, z.low);
  return { sizeX: x.size, sizeZ: z.size, forward: forwardOf(source), waterline };
};

/** The hull turned until it looks along `facing`. */
export const turnHull = (hull: Hull, facing: CardinalDir): Hull => {
  let turned = hull;
  while (turned.forward.dx !== facing.dx || turned.forward.dz !== facing.dz) {
    const { sizeX, sizeZ, forward, waterline: wet } = turned;
    turned = {
      sizeX: sizeZ,
      sizeZ: sizeX,
      forward: { dx: -forward.dz as CardinalDir['dx'], dz: forward.dx },
      waterline: {
        minX: sizeZ - wet.minZ - wet.sizeZ,
        minZ: wet.minX,
        sizeX: wet.sizeZ,
        sizeZ: wet.sizeX,
        draftTicks: wet.draftTicks,
      },
    };
  }
  return turned;
};

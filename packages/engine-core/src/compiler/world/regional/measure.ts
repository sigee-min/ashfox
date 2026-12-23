/**
 * The room a prop or actor takes, measured from its source: the footprint is what stands on the
 * ground, the crown is what reaches beyond it higher up. A source is placed with the base of its
 * bounds centred in the footprint, turned so that its forward points along the facing.
 */
import { measureModelParts } from '../../../model/collider';
import type { CardinalDir } from '../access';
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

/** The eight corners of every filled cell, in blocks. */
const gridPoints = (grid: StructureShapeGrid): Point[] => {
  const [sizeX, sizeY, sizeZ] = grid.size;
  const points: Point[] = [];
  for (let index = 0; index < sizeX * sizeY * sizeZ; index += 1) {
    if (grid.voxels[index]! <= 0) continue;
    const x = index % sizeX;
    const z = Math.floor(index / sizeX) % sizeZ;
    const y = Math.floor(index / (sizeX * sizeZ)) + (grid.originY ?? 0);
    for (let corner = 0; corner < 8; corner += 1) {
      points.push([x + (corner & 1), y + ((corner >> 1) & 1), z + (corner >> 2)]);
    }
  }
  return points;
};

export const measureObject = (source: ObjectSource, blockMeters: number): ObjectSize => {
  const isGrid = 'voxels' in source;
  const points: readonly Point[] = isGrid
    ? gridPoints(source)
    : measureModelParts(source.scene).flatMap((part) =>
        part.vertices.map(([x, y, z]): Point => [
          x / blockMeters,
          y / blockMeters,
          z / blockMeters,
        ]),
      );
  const forwardX = !isGrid && (source.forward === 'east' || source.forward === 'west');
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

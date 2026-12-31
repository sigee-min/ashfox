import { solidColumns } from '../../structure/bricks';
/**
 * The room a prop or actor takes, measured from its source: the footprint is what stands on the
 * ground, the crown is what reaches beyond it higher up. A source is placed with the base of its
 * bounds centred in the footprint, turned so that its forward points along the facing.
 */
import { measureModelParts } from '../../../model/collider';
import type { CardinalDir } from '../access';
import type { Waterline } from '../frontage';
import type { Hanging, PlacedObject, ObjectSource, StructureShapeGrid } from './types';

/** Height above the lowest point, in blocks, that still counts as standing on the ground. */
const BASE_HEIGHT = 1;
/** Overhang in blocks that is a detail of the thing and not a crown. */
const DETAIL = 0.25;

/** A part that stands out of the footprint, about the point that lands on the middle of it. */
interface Outlier {
  readonly x0: number;
  readonly x1: number;
  readonly z0: number;
  readonly z1: number;
  /** Its underside above the base. */
  readonly ticks: number;
}

export interface ObjectSize {
  readonly cell?: PlacedObject['cell'];
  readonly sizeX: number;
  readonly sizeZ: number;
  readonly heightTicks: number;
  /** Below the source origin; what a floating thing needs under the water line. */
  readonly draftTicks: number;
  readonly crown: number;
  readonly outliers: readonly Outlier[];
  /** Half of the larger side of the whole bounds; what a flying thing sweeps to each side. */
  readonly reach: number;
  readonly forward: CardinalDir;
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

/** Each contiguous column run has the same extrema and lowest contact as its cells. */
const gridSolids = (grid: StructureShapeGrid): Point[][] => {
  const [w] = grid.size,
    origin = grid.originY ?? 0;
  const solids: Point[][] = [];
  for (const [col, runs] of solidColumns(grid.voxels)) {
    const x = col % w,
      z = Math.floor(col / w);
    for (const { low, high } of runs)
      solids.push([
        [x, low + origin, z],
        [x + 1, low + origin, z + 1],
        [x, high + origin, z],
        [x + 1, high + origin, z + 1],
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

export const cellSize = (
  id: string,
  state = 0,
  forward: CardinalDir = { dx: 0, dz: 1 },
): ObjectSize => ({
  cell: { id, state },
  sizeX: 1,
  sizeZ: 1,
  heightTicks: 2,
  draftTicks: 0,
  crown: 0,
  outliers: [],
  reach: 1,
  forward,
});

export const measureObject = (source: ObjectSource, blockMeters: number): ObjectSize => {
  if ('blockId' in source && source.blockId)
    return cellSize(source.blockId, source.states?.initial, forwardOf(source));
  const solids = solidsOf(source, blockMeters);
  const points = solids.flat();
  const forward = forwardOf(source);
  if (points.length === 0) {
    const flat = { crown: 0, outliers: [], reach: 1 };
    return { sizeX: 1, sizeZ: 1, heightTicks: 2, draftTicks: 0, ...flat, forward };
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
  // Delivery puts the middle of a grid's ground cells, or of a model's bounds, on the footprint's.
  const [onX, onZ] = 'voxels' in source ? [baseX, baseZ] : [allX, allZ];
  const about = (part: ReturnType<typeof span>, on: ReturnType<typeof span>) => {
    const middle = (on.low + on.high) / 2;
    return [part.low - middle, part.high - middle] as const;
  };
  const outliers = solids.flatMap((solid): Outlier[] => {
    const [x0, x1] = about(span(solid, 0), onX);
    const [z0, z1] = about(span(solid, 2), onZ);
    const out = (low: number, high: number, side: number) =>
      Math.max(-low, high) > side / 2 + DETAIL;
    if (!out(x0, x1, baseX.size) && !out(z0, z1, baseZ.size)) return [];
    const ticks = Math.floor(2 * (span(solid, 1).low - height.low) + 1e-6);
    return [{ x0, x1, z0, z1, ticks }];
  });
  return {
    sizeX: baseX.size,
    sizeZ: baseZ.size,
    heightTicks: Math.ceil(2 * (height.high - height.low) - 1e-6),
    draftTicks: Math.max(0, Math.ceil(-2 * height.low - 1e-6)),
    crown: Math.max(0, Math.ceil(overhang - DETAIL)),
    outliers,
    reach: Math.ceil(Math.max(allX.size, allZ.size) / 2),
    forward,
  };
};

/** The footprint sides of a source that looks along `facing`. */
export const turned = (size: ObjectSize, facing: CardinalDir): ObjectSize =>
  (facing.dx !== 0) === (size.forward.dx !== 0)
    ? size
    : { ...size, sizeX: size.sizeZ, sizeZ: size.sizeX };

/** Quarter turns from south. */
const quarterOf = ({ dx, dz }: CardinalDir): number => (dz > 0 ? 0 : dx > 0 ? 1 : dz < 0 ? 2 : 3);

const hangings = new WeakMap<readonly Outlier[], Map<string, readonly Hanging[]>>();

/** The cells beside a footprint of these sides that a source looking along `facing` reaches over. */
export const hangingOf = (
  { outliers, forward }: ObjectSize,
  facing: CardinalDir,
  { sizeX, sizeZ }: Pick<ObjectSize, 'sizeX' | 'sizeZ'>,
  centerX: number,
  centerZ: number,
): readonly Hanging[] => {
  const turns = (quarterOf(facing) - quarterOf(forward) + 4) % 4;
  const key = `${turns}:${sizeX}:${sizeZ}:${centerX}:${centerZ}`;
  const known = hangings.get(outliers) ?? new Map<string, readonly Hanging[]>();
  hangings.set(outliers, known);
  const found = known.get(key);
  if (found) return found;
  const cells = new Map<string, Hanging>();
  const over = (low: number, high: number, center: number) => {
    const first = Math.floor(low + center + DETAIL);
    const last = Math.ceil(high + center - DETAIL) - 1;
    return Array.from({ length: Math.max(0, last - first + 1) }, (_, at) => first + at);
  };
  for (const { x0, x1, z0, z1, ticks } of outliers) {
    let [a, b, c, d] = [x0, x1, z0, z1];
    for (let turn = 0; turn < turns; turn += 1) [a, b, c, d] = [c, d, -b, -a];
    for (const x of over(a, b, centerX)) {
      for (const z of over(c, d, centerZ)) {
        if (x >= 0 && x < sizeX && z >= 0 && z < sizeZ) continue;
        const cell = `${x},${z}`;
        cells.set(cell, [x, z, Math.min(ticks, cells.get(cell)?.[2] ?? ticks)]);
      }
    }
  }
  const hanging = [...cells.values()];
  known.set(key, hanging);
  return hanging;
};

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

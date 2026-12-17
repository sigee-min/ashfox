import { SUBVOXEL_UNITS_PER_BLOCK } from '../contract';
import type { CardinalFacing, IntVec2, IntVec3 } from '../../../project/structure/contract';
import { FNV1A_OFFSET, fnv1a32 } from '@ashfox/internal-contracts';
import {
  type MezzanineVolumeSpec,
  type PlatformVolumeSpec,
  type StructureRoomMeta,
  type VolumeAnchor,
  type InteriorOpeningSpan,
  type InteriorRoomInput,
  type SubVoxelBoxIR,
} from '../contract';
import { classifyRoomCell, isOpeningCell } from '../spatial';
import type { GridOccupancyQuery } from '../meta/physics';

export type BoxBounds6 = readonly [number, number, number, number, number, number];

export type TileTuple = readonly [string, string, string, string, string, string];

export type Layer = SubVoxelBoxIR['layer'];

export type BandTuple = readonly [
  string,
  number,
  number,
  number,
  number,
  string,
  string,
  Layer,
  string?,
];

export type VerticalSpan = readonly [number, number];

export interface WallFrame {
  readonly fixed: number;
  readonly inward: 1 | -1;
  readonly alongX: boolean;
}

export interface WallSpan extends WallFrame {
  readonly wall: CardinalFacing;
  readonly uMin: number;
  readonly uMax: number;
}

export const wallAlongX = (wall: CardinalFacing): boolean => wall === 'north' || wall === 'south';

/** The interior-face datum and axes for a wall at a block coordinate. */
export const resolveWallFrame = (wall: CardinalFacing, wallB: number): WallFrame => {
  const inward = wall === 'north' || wall === 'west' ? 1 : -1;
  return {
    fixed: inward > 0 ? (wallB + 1) * SUBVOXEL_UNITS_PER_BLOCK : wallB * SUBVOXEL_UNITS_PER_BLOCK,
    inward,
    alongX: wallAlongX(wall),
  };
};

/** Maps an ordered along-wall/height/normal box to world X/Y/Z bounds. */
export const axialBox = (
  alongX: boolean,
  u0: number,
  y0: number,
  d0: number,
  u1: number,
  y1: number,
  d1: number,
): BoxBounds6 => (alongX ? [u0, y0, d0, u1, y1, d1] : [d0, y0, u0, d1, y1, u1]);

/** Projects ordered signed depth offsets from the interior face to ordered world bounds. */
export const projectInwardSpan = (
  frame: WallFrame,
  p0: number,
  p1: number,
): readonly [number, number] =>
  frame.inward > 0 ? [frame.fixed + p0, frame.fixed + p1] : [frame.fixed - p1, frame.fixed - p0];

export const subvoxelBox = (
  id: string,
  b: BoxBounds6,
  tile_id: string,
  semantic_tag?: string,
  layer: SubVoxelBoxIR['layer'] = 'opaque',
  color_tint?: string,
): SubVoxelBoxIR => ({
  id,
  from_16: [b[0], b[1], b[2]],
  to_16: [b[3], b[4], b[5]],
  tile_id,
  layer,
  collides: false,
  contactShade: true,
  lightSource: layer === 'emissive',
  fixture: 'trim',
  ...(semantic_tag ? { semantic_tag } : {}),
  ...(color_tint ? { color_tint } : {}),
});

export const roomWallCoords = (from: IntVec3, to: IntVec3): readonly WallSpan[] => {
  const [xMin, xMax, zMin, zMax] = [from[0] + 1, to[0] - 1, from[2] + 1, to[2] - 1];
  return [
    { wall: 'north', ...resolveWallFrame('north', from[2]), uMin: xMin, uMax: xMax },
    { wall: 'south', ...resolveWallFrame('south', to[2]), uMin: xMin, uMax: xMax },
    { wall: 'west', ...resolveWallFrame('west', from[0]), uMin: zMin, uMax: zMax },
    { wall: 'east', ...resolveWallFrame('east', to[0]), uMin: zMin, uMax: zMax },
  ];
};

// --- Moved from volume/circulation/place for strict DAG ---
export interface CellSpan {
  readonly y0: number;
  readonly y1: number;
}
export type OccupiedMap = Map<number, CellSpan[]>;
export type ReadonlyOccupiedMap = ReadonlyMap<number, readonly CellSpan[]>;

export interface InteriorBounds {
  readonly x0: number;
  readonly x1: number;
  readonly z0: number;
  readonly z1: number;
  readonly floorY: number;
  readonly slabY: number;
  readonly ceilY: number;
  readonly shape?: StructureRoomMeta['shape'];
}

export interface StructuralOccupancyGrid {
  readonly physics: GridOccupancyQuery;
  readonly shape?: StructureRoomMeta['shape'];
}

export interface StairMasks {
  /** Columns filled by staircase steps; never walkable on this floor. */
  readonly stepCells: ReadonlySet<number>;
  /** Step columns plus mezzanine stair feet; kept free of floor trim and corridors. */
  readonly shaftCells: ReadonlySet<number>;
  /** Columns whose ceiling stays open above a climbing staircase. */
  readonly headroomCells: ReadonlySet<number>;
  /** Floor-level entry and exit landings. */
  readonly landingCells: ReadonlySet<number>;
}

/**
 * Structural occupancy of one room (walls, openings, stairs, sculpted volumes), resolved once
 * before any trim, decor, corridor, or furniture that has to avoid it.
 */
export interface StructuralOccupancy {
  readonly bounds: InteriorBounds;
  readonly volumeBoxes: readonly SubVoxelBoxIR[];
  readonly shellBoxes: readonly SubVoxelBoxIR[];
  readonly stairs: StairMasks;
  readonly partitionCells: ReadonlySet<number>;
  readonly solids: ReadonlyOccupiedMap;
  /** Real voxel collision spans, distinct from the synthetic keep-clear and trim spans. */
  readonly gridSolids: ReadonlyOccupiedMap;
  readonly solidAt: GridOccupancyQuery['solidAt'];
  readonly unsupportedFloor: ReadonlySet<number>;
  readonly ceilingSupports: ReadonlySet<number>;
  readonly floorSupports: ReadonlyOccupiedMap;
  readonly doorClear: ReadonlyOccupiedMap;
  readonly windowClear: ReadonlyOccupiedMap;
  readonly stairClear: ReadonlyOccupiedMap;
}

interface SafeCorbelPartition {
  readonly safe: readonly IntVec3[];
  readonly blocked: readonly IntVec3[];
}

/** Guards exterior corbels against penetrating enclosed interior rooms or openings. */
export const filterSafeExteriorCorbels = (
  candidates: readonly IntVec3[],
  rooms: readonly Pick<StructureRoomMeta, 'from' | 'to' | 'enclosed'>[],
  openings: readonly InteriorOpeningSpan[] = [],
): SafeCorbelPartition => {
  const safe: IntVec3[] = [];
  const blocked: IntVec3[] = [];
  for (const cell of candidates) {
    if (
      isOpeningCell(openings, ...cell) ||
      rooms.some((room) => room.enclosed && classifyRoomCell(room, ...cell) === 'interior')
    ) {
      blocked.push(cell);
    } else {
      safe.push(cell);
    }
  }
  return { safe, blocked };
};

export const hashSeed01 = (seed: number, salt: string): number =>
  fnv1a32(salt, (FNV1A_OFFSET ^ (seed | 0)) >>> 0) / 4294967296;

interface VolumeRect {
  readonly ox: number;
  readonly oz: number;
  readonly w: number;
  readonly d: number;
}

export interface ZoneFootprint {
  readonly x0: number;
  readonly x1: number;
  readonly z0: number;
  readonly z1: number;
}

const WEST = new Set<VolumeAnchor>(['west', 'nw', 'sw']);

const EAST = new Set<VolumeAnchor>(['east', 'ne', 'se']);

const NORTH = new Set<VolumeAnchor>(['north', 'nw', 'ne']);

const SOUTH = new Set<VolumeAnchor>(['south', 'sw', 'se']);

/** Anchors a [w, d] footprint inside inclusive [ix0..ix1, iz0..iz1] interior bounds. */
export const resolveAnchor = (
  anchor: VolumeAnchor,
  ix0: number,
  ix1: number,
  iz0: number,
  iz1: number,
  w: number,
  d: number,
): IntVec2 => {
  const [cx, cz] = [Math.floor((ix0 + ix1 - w + 1) / 2), Math.floor((iz0 + iz1 - d + 1) / 2)];
  return [
    Math.max(ix0, WEST.has(anchor) ? ix0 : EAST.has(anchor) ? ix1 - w + 1 : cx),
    Math.max(iz0, NORTH.has(anchor) ? iz0 : SOUTH.has(anchor) ? iz1 - d + 1 : cz),
  ];
};

const mezSpan = (
  min: number,
  max: number,
  on: CardinalFacing,
  lo: CardinalFacing,
  hi: CardinalFacing,
  depth: number,
): IntVec2 =>
  on === hi
    ? [Math.max(min, max - depth + 1), max]
    : on === lo
      ? [min, Math.min(max, min + depth - 1)]
      : [min, max];

/** Resolves block footprint [ox, oz, w, d] for a platform or sunken volume inside room bounds. */
export const resolvePlatformRect = (
  room: Pick<InteriorRoomInput, 'bounds_from' | 'bounds_to'>,
  spec: PlatformVolumeSpec,
): VolumeRect => {
  const [bf, bt] = [room.bounds_from, room.bounds_to];
  const [w, d] = [
    Math.max(1, Math.min(spec.size[0], bt[0] - bf[0] - 1)),
    Math.max(1, Math.min(spec.size[1], bt[2] - bf[2] - 1)),
  ];
  const [ox, oz] =
    spec.from ??
    resolveAnchor(spec.on ?? 'north', bf[0] + 1, bt[0] - 1, bf[2] + 1, bt[2] - 1, w, d);
  return { ox, oz, w, d };
};

/** Resolves block footprint [ox, oz, w, d] for a mezzanine deck inside room bounds. */
export const resolveMezzanineRect = (
  room: Pick<InteriorRoomInput, 'bounds_from' | 'bounds_to'>,
  spec: MezzanineVolumeSpec,
): VolumeRect => {
  const [bf, bt] = [room.bounds_from, room.bounds_to];
  const [ox0, ox1] = mezSpan(bf[0] + 1, bt[0] - 1, spec.on, 'west', 'east', spec.depth);
  const [oz0, oz1] = mezSpan(bf[2] + 1, bt[2] - 1, spec.on, 'north', 'south', spec.depth);
  return { ox: ox0, oz: oz0, w: ox1 - ox0 + 1, d: oz1 - oz0 + 1 };
};

export const rectToFootprint = (rect: VolumeRect): ZoneFootprint => ({
  x0: rect.ox,
  x1: rect.ox + rect.w - 1,
  z0: rect.oz,
  z1: rect.oz + rect.d - 1,
});

/** Resolves inclusive interior [x0..x1, z0..z1] cell bounds for a zone_id or the full room. */

export const wallStripBox = (
  id: string,
  wc: WallSpan,
  s: readonly [number, number, number, number, number, number?],
  tile: string,
  tag: string,
  layer: SubVoxelBoxIR['layer'] = 'opaque',
  tint?: string,
): SubVoxelBoxIR => {
  const [u0, u1, y0, y1, depth, off = 0] = s;
  const [d0, d1] = projectInwardSpan(wc, off, depth);
  const b = axialBox(wc.alongX, u0, y0, d0, u1, y1, d1);
  return subvoxelBox(id, b, tile, tag, layer, tint);
};

export const box = subvoxelBox;
export const strip = wallStripBox;

export interface ClippedOpening {
  readonly opU0: number;
  readonly opU1: number;
  readonly runs: readonly (readonly [number, number])[];
  readonly leftOverhangClear: boolean;
  readonly rightOverhangClear: boolean;
}

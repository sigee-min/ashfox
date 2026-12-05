import type { CardinalFacing } from '../../../project/structure/contract';
import type { BlockDescriptor, BlockRenderLayer } from '../tiles/blocks';
import { tileSemantics } from '../tiles/tileSemantics';
import type { StructureGrid, StructureOpeningMeta, StructureRoomMeta } from '../contract';
import { voxelAt } from '../gridQuery';
import { bx, MASK_D, MASK_U, MASK_UD, type LocalBoxSpec } from './subvoxelBox';

export const corbelStepSpecs = (
  dir: CardinalFacing,
  corbelTile: string,
  bracketTile?: string,
): readonly LocalBoxSpec[] => {
  const alongX = dir === 'east' || dir === 'west';
  const inwardLow = dir === 'east' || dir === 'south';
  const d0 = inwardLow ? 0 : 4;
  const d1 = inwardLow ? 12 : 16;
  const b0 = inwardLow ? 0 : 8;
  const b1 = inwardLow ? 8 : 16;
  const out: LocalBoxSpec[] = [
    alongX
      ? bx(d0, 9, 5.5, d1, 16, 10.5, corbelTile, 'opaque', MASK_U)
      : bx(5.5, 9, d0, 10.5, 16, d1, corbelTile, 'opaque', MASK_U),
  ];
  if (bracketTile && bracketTile !== corbelTile) {
    out.push(
      alongX
        ? bx(b0, 4, 6.5, b1, 9, 9.5, bracketTile, 'opaque', MASK_U)
        : bx(6.5, 4, b0, 9.5, 9, b1, bracketTile, 'opaque', MASK_U),
    );
  }
  return out;
};

export const chimneyCapSpecs = (collarTile: string, onSlab: boolean): readonly LocalBoxSpec[] =>
  onSlab
    ? [
        bx(4, 8, 4, 12, 15, 12, 'iron_flue', 'opaque', MASK_UD),
        bx(3.5, 14.5, 3.5, 12.5, 16, 12.5, 'iron_flue', 'opaque', MASK_D),
      ]
    : [
        bx(2, 0, 2, 14, 3, 14, collarTile, 'opaque', MASK_D),
        bx(4, 3, 4, 12, 11, 12, 'iron_flue', 'opaque', MASK_UD),
        bx(3.5, 11, 3.5, 12.5, 12.5, 12.5, 'iron_flue', 'opaque', MASK_D),
      ];

export const windowMullionSpecs = (
  alongX: boolean,
  mullionTile: string,
): readonly LocalBoxSpec[] => [
  bx(
    alongX ? 7.4 : 6.8,
    0,
    alongX ? 6.8 : 7.4,
    alongX ? 8.6 : 9.2,
    16,
    alongX ? 9.2 : 8.6,
    mullionTile,
  ),
  alongX ? bx(0, 7.4, 6.8, 16, 8.6, 9.2, mullionTile) : bx(6.8, 7.4, 0, 9.2, 8.6, 16, mullionTile),
];

export const pilasterSpecs = (
  ox: -1 | 1,
  oz: -1 | 1,
  trimTile: string,
  depth = 2,
): readonly LocalBoxSpec[] => {
  const [ax0, az0] = [ox < 0 ? -depth : 16, oz < 0 ? -depth : 11];
  const [bx0, bz0] = [ox < 0 ? 0 : 11, oz < 0 ? -depth : 16];
  return [
    bx(ax0, 0, az0, ax0 + depth, 16, az0 + 5 + depth, trimTile),
    bx(bx0, 0, bz0, bx0 + 5, 16, bz0 + depth, trimTile),
  ];
};

export const writeOutwardBoxSpec = (
  out: {
    from: [number, number, number];
    to: [number, number, number];
    tileOverride?: string;
    layer?: BlockRenderLayer;
  },
  dir: CardinalFacing,
  d0: number,
  d1: number,
  u0: number,
  u1: number,
  y0: number,
  y1: number,
  tileId: string,
  layer: BlockRenderLayer = 'opaque',
): void => {
  out.tileOverride = tileId;
  out.layer = layer;
  out.from[1] = y0;
  out.to[1] = y1;
  const n = dir === 'north' || dir === 'west';
  const zAxis = dir === 'north' || dir === 'south';
  const dn0 = n ? -d1 : 16 + d0;
  const dn1 = n ? -d0 : 16 + d1;
  out.from[0] = zAxis ? u0 : dn0;
  out.to[0] = zAxis ? u1 : dn1;
  out.from[2] = zAxis ? dn0 : u0;
  out.to[2] = zAxis ? dn1 : u1;
};

export const writeStripSpec = (
  out: {
    from: [number, number, number];
    to: [number, number, number];
    tileOverride?: string;
    layer?: BlockRenderLayer;
  },
  dir: CardinalFacing,
  depth: number,
  u0: number,
  u1: number,
  y0: number,
  y1: number,
  tileId: string,
  layer: BlockRenderLayer = 'opaque',
): void => writeOutwardBoxSpec(out, dir, 0, depth, u0, u1, y0, y1, tileId, layer);

export const OUTWARD: Readonly<Record<CardinalFacing, readonly [number, number]>> = {
  north: [0, -1],
  south: [0, 1],
  east: [1, 0],
  west: [-1, 0],
};
export const PERP_DIRS: Readonly<
  Record<CardinalFacing, readonly [CardinalFacing, CardinalFacing]>
> = {
  north: ['west', 'east'],
  south: ['west', 'east'],
  east: ['north', 'south'],
  west: ['north', 'south'],
};

const isTimberWallTile = (t: string): boolean =>
  tileSemantics(t).normal === 'plank' ||
  t === 'plaster_white' ||
  t === 'plaster_cream' ||
  t === 'terracotta';

export const isChimneyBrickTile = (t: string): boolean =>
  t === 'bricks' || t === 'deepslate_tiles' || t === 'deepslate_bricks';

const addUpperLevels = <T>(levels: Set<number>, items: readonly T[], yOf: (item: T) => number) => {
  if (items.length === 0) return;
  const minY = items.reduce((m, item) => Math.min(m, yOf(item)), yOf(items[0]!));
  for (const item of items) if (yOf(item) > minY) levels.add(yOf(item));
};

export const collectBeltCourseLevels = (grid: StructureGrid): readonly number[] => {
  const levels = new Set<number>();
  addUpperLevels(levels, grid.floors, (f) => f.y);
  addUpperLevels(levels, grid.rooms, (r) => r.from[1]);
  return [...levels].sort((a, b) => a - b);
};

export const openingSpan = (op: StructureOpeningMeta) => {
  const alongX = op.wall === 'north' || op.wall === 'south';
  const [tx, tz] = [alongX ? 1 : 0, alongX ? 0 : 1];
  return { alongX, tx, tz, len: (alongX ? op.to[0] - op.from[0] : op.to[2] - op.from[2]) + 1 };
};

export const isSolidOpaqueAt = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  x: number,
  y: number,
  z: number,
): boolean => {
  const s = grid.size;
  if (x < 0 || x >= s[0] || y < 0 || y >= s[1] || z < 0 || z >= s[2]) return false;
  const idx = (y * s[2] + z) * s[0] + x;
  const v = grid.voxels[idx]!;
  return v > 0 && grid.customTags[idx] === null && descriptors[v]!.solidOpaque;
};

export const isTrueAirAt = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  x: number,
  y: number,
  z: number,
): boolean => {
  const s = grid.size;
  if (x < 0 || x >= s[0] || y < 0 || y >= s[1] || z < 0 || z >= s[2]) return true;
  const v = grid.voxels[(y * s[2] + z) * s[0] + x]!;
  return v <= 0 || !descriptors[v]!.solidOpaque;
};

export const isTimberRoom = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  room: StructureRoomMeta,
): boolean => {
  const [x0, y0, z0] = room.from;
  const [x1, y1, z1] = room.to;
  const my = Math.min(y1 - 1, Math.max(y0 + 1, Math.floor((y0 + y1) / 2)));
  return [
    [x0, z0],
    [x1, z0],
    [x0 + 1, z0],
    [x0, z0 + 1],
    [x1, z1],
  ].some(([px, pz]) => {
    const v = voxelAt(grid, px!, my, pz!);
    return v > 0 && isTimberWallTile(descriptors[v]!.side);
  });
};

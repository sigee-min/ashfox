import { CUBE_FACE_FRAMES } from '../../../model/scene';
import type { CardinalFacing } from '../../../project/structure/contract';
import type { BlockDescriptor, BlockRenderLayer } from '../tiles/blocks';
import { tileSemantics } from '../tiles/tileSemantics';
import type { StructureGrid, StructureOpeningMeta, StructureRoomMeta } from '../contract';
import { CARDINALS, OPPOSITE, mapCardinals, nativeVoxelAt } from '../gridQuery';
import { bx, MASK_D, MASK_U, MASK_UD, type LocalBoxSpec } from './subvoxelBox';

export const corbelStepSpecs = (
  dir: CardinalFacing,
  corbelTile: string,
  bracketTile?: string,
): readonly LocalBoxSpec[] => {
  const { axes, normalSign } = CUBE_FACE_FRAMES[dir];
  const alongX = axes[0] === 0;
  const inwardLow = normalSign > 0;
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

export const positiveWallCoordinate = (depth: number): number => 16 + depth;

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
  const {
    axes: [axis, u],
    normalSign,
  } = CUBE_FACE_FRAMES[dir];
  out.from[axis] = normalSign < 0 ? -d1 : positiveWallCoordinate(d0);
  out.to[axis] = normalSign < 0 ? -d0 : positiveWallCoordinate(d1);
  out.from[u] = u0;
  out.to[u] = u1;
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

export const OUTWARD = mapCardinals((dir) => {
  const [x, , z] = CUBE_FACE_FRAMES[dir].normal;
  return Object.freeze([x, z] as const);
});

export const PERP_DIRS = mapCardinals((dir) => {
  const u = CUBE_FACE_FRAMES[dir].axes[1];
  const perpendiculars = CARDINALS.filter((c) => CUBE_FACE_FRAMES[c].axes[0] === u);
  const negative = perpendiculars.find((c) => CUBE_FACE_FRAMES[c].normalSign < 0)!;
  return Object.freeze([negative, OPPOSITE[negative]] as const);
});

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
  const u = CUBE_FACE_FRAMES[op.wall].axes[1];
  const alongX = u === 0;
  return { alongX, tx: alongX ? 1 : 0, tz: alongX ? 0 : 1, len: op.to[u] - op.from[u] + 1 };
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
  const i = (y * s[2] + z) * s[0] + x;
  if (grid.customTags[i] !== null) return false;
  const v = grid.voxels[i]!;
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
    const v = nativeVoxelAt(grid, px!, my, pz!);
    return v > 0 && isTimberWallTile(descriptors[v]!.side);
  });
};

import type { CardinalFacing } from '../../project/structure/contract';
import type { StructureGrid } from '../../compiler/structure/contract';
import { isExteriorAir } from './enclosure';
import type { PaletteStateMeta } from './paletteMeta';

export interface WallDirAxis {
  readonly dir: CardinalFacing;
  readonly ox: number;
  readonly oz: number;
  readonly alongX: boolean;
}

export const WALL_DIRS: readonly WallDirAxis[] = [
  { dir: 'north', ox: 0, oz: -1, alongX: true },
  { dir: 'south', ox: 0, oz: 1, alongX: true },
  { dir: 'east', ox: 1, oz: 0, alongX: false },
  { dir: 'west', ox: -1, oz: 0, alongX: false },
];

const UV_OFFSETS: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

const OPENING_OFFSETS: readonly (readonly [number, number])[] = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
  [-2, 0],
  [2, 0],
  [0, -2],
  [0, 2],
  [-1, -1],
  [1, -1],
  [-1, 1],
  [1, 1],
];

const SURFACE_ALIASES: Readonly<Record<string, string>> = {
  plaster_white: 'plaster',
  plaster_cream: 'plaster',
  white_concrete: 'white_concrete',
  smooth_quartz: 'white_concrete',
  stone_bricks: 'stone_bricks',
  mossy_stone_bricks: 'stone_bricks',
  cobblestone: 'cobblestone',
  mossy_cobblestone: 'cobblestone',
  deepslate_bricks: 'deepslate',
  deepslate_tiles: 'deepslate',
};

const LIGHT_MONOTONE_GROUPS = new Set([
  'plaster',
  'white_concrete',
  'light_gray_concrete',
  'terracotta',
]);

const classifySurface = (side: string): { readonly group: string; readonly isLight: boolean } => {
  const group = SURFACE_ALIASES[side] ?? side;
  return { group, isLight: LIGHT_MONOTONE_GROUPS.has(group) };
};

const readBlankCellGroup = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  outdoorMask: Uint8Array,
  axis: WallDirAxis,
  x: number,
  y: number,
  z: number,
): { readonly group: string; readonly isLight: boolean } | null => {
  const [w, _h, d] = grid.size;
  const idx = (y * d + z) * w + x;
  const st = grid.voxels[idx]!;
  if (st <= 0 || grid.customTags[idx] !== null) return null;
  const meta = paletteMeta[st]!;
  const desc = meta.descriptor;
  if (!desc.solidOpaque || desc.framing || desc.light || meta.isOpening) return null;
  if (!isExteriorAir(grid, outdoorMask, x + axis.ox, y, z + axis.oz)) return null;
  return classifySurface(desc.side);
};

const isOpeningVoxel = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  x: number,
  y: number,
  z: number,
): boolean => {
  const [w, h, d] = grid.size;
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return false;
  const st = grid.voxels[(y * d + z) * w + x]!;
  return st > 0 && paletteMeta[st]!.isOpening;
};

const hasAdjacentOpening = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  axis: WallDirAxis,
  v: number,
  u: number,
  y: number,
): boolean => {
  const inwardV = v - (axis.ox + axis.oz);
  for (const [du, dy] of OPENING_OFFSETS) {
    const nu = u + du;
    const ny = y + dy;
    const x0 = axis.alongX ? nu : v;
    const z0 = axis.alongX ? v : nu;
    if (isOpeningVoxel(grid, paletteMeta, x0, ny, z0)) return true;
    const x1 = axis.alongX ? nu : inwardV;
    const z1 = axis.alongX ? inwardV : nu;
    if (isOpeningVoxel(grid, paletteMeta, x1, ny, z1)) return true;
  }
  return false;
};

export interface CompBounds {
  readonly minU: number;
  readonly maxU: number;
  readonly minY: number;
  readonly maxY: number;
  readonly area: number;
  readonly hasOpening: boolean;
  readonly cells: readonly number[];
}

export interface SliceBuffers {
  readonly groups: string[];
  readonly isLight: Uint8Array;
  readonly nearOpen: Uint8Array;
  readonly seen: Uint8Array;
  readonly compMask: Uint8Array;
  readonly heights: Int32Array;
  readonly stackL: Int32Array;
  readonly stackH: Int32Array;
}

export const createSliceBuffers = (uLen: number, h: number): SliceBuffers => {
  const len = uLen * h;
  return {
    groups: new Array<string>(len).fill(''),
    isLight: new Uint8Array(len),
    nearOpen: new Uint8Array(len),
    seen: new Uint8Array(len),
    compMask: new Uint8Array(len),
    heights: new Int32Array(uLen),
    stackL: new Int32Array(uLen),
    stackH: new Int32Array(uLen),
  };
};

const fillSliceCell = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  outdoorMask: Uint8Array,
  axis: WallDirAxis,
  v: number,
  u: number,
  y: number,
  uLen: number,
  buf: SliceBuffers,
): boolean => {
  const x = axis.alongX ? u : v;
  const z = axis.alongX ? v : u;
  const cell = readBlankCellGroup(grid, paletteMeta, outdoorMask, axis, x, y, z);
  if (!cell) return false;
  const cellIdx = y * uLen + u;
  buf.groups[cellIdx] = cell.group;
  buf.isLight[cellIdx] = cell.isLight ? 1 : 0;
  if (hasAdjacentOpening(grid, paletteMeta, axis, v, u, y)) {
    buf.nearOpen[cellIdx] = 1;
  }
  return true;
};

export const fillSlice = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  outdoorMask: Uint8Array,
  axis: WallDirAxis,
  v: number,
  uLen: number,
  h: number,
  buf: SliceBuffers,
  beltYSet: ReadonlySet<number>,
): boolean => {
  buf.groups.fill('');
  buf.isLight.fill(0);
  buf.nearOpen.fill(0);
  buf.seen.fill(0);
  let any = false;
  for (let y = 1; y < h; y += 1) {
    if (beltYSet.has(y)) continue;
    for (let u = 0; u < uLen; u += 1) {
      if (fillSliceCell(grid, paletteMeta, outdoorMask, axis, v, u, y, uLen, buf)) any = true;
    }
  }
  return any;
};

const pushNeighbor = (
  nu: number,
  ny: number,
  uLen: number,
  h: number,
  target: string,
  buf: SliceBuffers,
  stack: number[],
): void => {
  if (nu < 0 || nu >= uLen || ny < 1 || ny >= h) return;
  const ni = ny * uLen + nu;
  if (buf.seen[ni] !== 0 || buf.groups[ni] !== target) return;
  buf.seen[ni] = 1;
  stack.push(ni);
};

export const floodComponent = (
  startIdx: number,
  uLen: number,
  h: number,
  buf: SliceBuffers,
): CompBounds => {
  const target = buf.groups[startIdx]!;
  buf.seen[startIdx] = 1;
  const stack = [startIdx];
  const cells: number[] = [];
  let minU = startIdx % uLen;
  let maxU = minU;
  let minY = Math.floor(startIdx / uLen);
  let maxY = minY;
  let hasOpening = false;
  while (stack.length > 0) {
    const cur = stack.pop()!;
    cells.push(cur);
    if (buf.nearOpen[cur] === 1) hasOpening = true;
    const cy = Math.floor(cur / uLen);
    const cu = cur % uLen;
    if (cu < minU) minU = cu;
    if (cu > maxU) maxU = cu;
    if (cy < minY) minY = cy;
    if (cy > maxY) maxY = cy;
    for (const [du, dy] of UV_OFFSETS) {
      pushNeighbor(cu + du, cy + dy, uLen, h, target, buf, stack);
    }
  }
  return { minU, maxU, minY, maxY, area: cells.length, hasOpening, cells };
};

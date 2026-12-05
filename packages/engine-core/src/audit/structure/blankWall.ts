import type { CardinalFacing } from '../../project/structure/contract';
import type { StructureGrid } from '../../compiler/structure/contract';
import type { PaletteStateMeta } from './paletteMeta';

export interface BlankWallSummary {
  readonly exceeded: boolean;
  readonly area: number;
  readonly rectArea: number;
  readonly rectW: number;
  readonly rectH: number;
  readonly direction: CardinalFacing;
  readonly material: string;
  readonly isLightMonotone: boolean;
}

interface WallDirAxis {
  readonly dir: CardinalFacing;
  readonly ox: number;
  readonly oz: number;
  readonly alongX: boolean;
}

const WALL_DIRS: readonly WallDirAxis[] = [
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

const isOutwardExterior = (
  grid: StructureGrid,
  interiorMask: Uint8Array,
  x: number,
  y: number,
  z: number,
): boolean => {
  const [w, _h, d] = grid.size;
  if (x < 0 || x >= w || z < 0 || z >= d) return true;
  const nIdx = (y * d + z) * w + x;
  return grid.voxels[nIdx]! <= 0 && interiorMask[nIdx] === 0;
};

const readBlankCellGroup = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  interiorMask: Uint8Array,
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
  if (!isOutwardExterior(grid, interiorMask, x + axis.ox, y, z + axis.oz)) return null;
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

interface RectBest {
  area: number;
  w: number;
  h: number;
}

const scanHistogramBest = (heights: Int32Array, uLen: number, best: RectBest): void => {
  for (let u = 0; u < uLen; u += 1) {
    let minH = heights[u]!;
    for (let u2 = u; u2 < uLen && heights[u2]! > 0; u2 += 1) {
      minH = Math.min(minH, heights[u2]!);
      const area = minH * (u2 - u + 1);
      if (area <= best.area) continue;
      best.area = area;
      best.w = u2 - u + 1;
      best.h = minH;
    }
  }
};

const maxInscribedRect = (
  mask: Uint8Array,
  uLen: number,
  h: number,
): { readonly area: number; readonly w: number; readonly h: number } => {
  const heights = new Int32Array(uLen);
  const best: RectBest = { area: 0, w: 0, h: 0 };
  for (let y = 1; y < h; y += 1) {
    const row = y * uLen;
    for (let u = 0; u < uLen; u += 1) heights[u] = mask[row + u] ? heights[u]! + 1 : 0;
    scanHistogramBest(heights, uLen, best);
  }
  return best;
};

interface SliceBuffers {
  readonly groups: string[];
  readonly isLight: Uint8Array;
  readonly nearOpen: Uint8Array;
  readonly seen: Uint8Array;
  readonly compMask: Uint8Array;
}

const createSliceBuffers = (len: number): SliceBuffers => ({
  groups: new Array<string>(len).fill(''),
  isLight: new Uint8Array(len),
  nearOpen: new Uint8Array(len),
  seen: new Uint8Array(len),
  compMask: new Uint8Array(len),
});

const fillSliceCell = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  interiorMask: Uint8Array,
  axis: WallDirAxis,
  v: number,
  u: number,
  y: number,
  uLen: number,
  buf: SliceBuffers,
): boolean => {
  const x = axis.alongX ? u : v;
  const z = axis.alongX ? v : u;
  const cell = readBlankCellGroup(grid, paletteMeta, interiorMask, axis, x, y, z);
  if (!cell) return false;
  const cellIdx = y * uLen + u;
  buf.groups[cellIdx] = cell.group;
  buf.isLight[cellIdx] = cell.isLight ? 1 : 0;
  if (hasAdjacentOpening(grid, paletteMeta, axis, v, u, y)) {
    buf.nearOpen[cellIdx] = 1;
  }
  return true;
};

const fillSlice = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  interiorMask: Uint8Array,
  axis: WallDirAxis,
  v: number,
  uLen: number,
  h: number,
  buf: SliceBuffers,
): boolean => {
  buf.groups.fill('');
  buf.isLight.fill(0);
  buf.nearOpen.fill(0);
  buf.seen.fill(0);
  let any = false;
  for (let y = 1; y < h; y += 1) {
    for (let u = 0; u < uLen; u += 1) {
      if (fillSliceCell(grid, paletteMeta, interiorMask, axis, v, u, y, uLen, buf)) any = true;
    }
  }
  return any;
};

const floodComponent = (
  startIdx: number,
  uLen: number,
  h: number,
  buf: SliceBuffers,
): { readonly area: number; readonly hasOpening: boolean } => {
  const target = buf.groups[startIdx]!;
  buf.compMask.fill(0);
  buf.seen[startIdx] = 1;
  const stack = [startIdx];
  let area = 0;
  let hasOpening = false;
  while (stack.length > 0) {
    const cur = stack.pop()!;
    buf.compMask[cur] = 1;
    area += 1;
    if (buf.nearOpen[cur] === 1) hasOpening = true;
    const cy = Math.floor(cur / uLen);
    const cu = cur % uLen;
    for (const [du, dy] of UV_OFFSETS) {
      const nu = cu + du;
      const ny = cy + dy;
      if (nu < 0 || nu >= uLen || ny < 1 || ny >= h) continue;
      const ni = ny * uLen + nu;
      if (buf.seen[ni] === 0 && buf.groups[ni] === target) {
        buf.seen[ni] = 1;
        stack.push(ni);
      }
    }
  }
  return { area, hasOpening };
};

const isBlankViolation = (
  isLight: boolean,
  hasOpening: boolean,
  area: number,
  rect: { readonly area: number; readonly w: number; readonly h: number },
  hasTrimArticulation: boolean,
): boolean => {
  if (rect.w < 4 || rect.h < 3) return false;
  if (hasTrimArticulation && rect.h <= 5 && rect.area <= 44 && (area <= 44 || hasOpening)) {
    return false;
  }
  if (isLight) return rect.area >= 30 || (!hasOpening && area >= 40);
  return (rect.h >= 4 && rect.area >= 32) || (!hasOpening && area >= 46);
};

const scoreCandidate = (cand: BlankWallSummary): number =>
  (cand.exceeded ? 10_000 : 0) + (cand.isLightMonotone ? 500 : 0) + cand.rectArea * 10 + cand.area;

const scanSliceWorst = (
  axis: WallDirAxis,
  uLen: number,
  h: number,
  buf: SliceBuffers,
  hasTrimArticulation: boolean,
  worst: BlankWallSummary,
): BlankWallSummary => {
  let best = worst;
  for (let i = uLen; i < uLen * h; i += 1) {
    if (!buf.groups[i] || buf.seen[i] === 1) continue;
    const isLight = buf.isLight[i] === 1;
    const material = buf.groups[i]!;
    const { area, hasOpening } = floodComponent(i, uLen, h, buf);
    const rect = maxInscribedRect(buf.compMask, uLen, h);
    const cand: BlankWallSummary = {
      exceeded: isBlankViolation(isLight, hasOpening, area, rect, hasTrimArticulation),
      area,
      rectArea: rect.area,
      rectW: rect.w,
      rectH: rect.h,
      direction: axis.dir,
      material,
      isLightMonotone: isLight,
    };
    if (scoreCandidate(cand) > scoreCandidate(best)) best = cand;
  }
  return best;
};

/**
 * Measures contiguous featureless exterior wall spans per cardinal elevation and flags large
 * unarticulated sidewall or gable expanses (with stricter limits on light monotone plaster/concrete).
 */
export const analyzeBlankExteriorWalls = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  interiorMask: Uint8Array,
  trimCount = 0,
): BlankWallSummary => {
  const hasTrimArticulation = trimCount >= 20;
  const [w, h, d] = grid.size;
  let worst: BlankWallSummary = {
    exceeded: false,
    area: 0,
    rectArea: 0,
    rectW: 0,
    rectH: 0,
    direction: 'north',
    material: 'none',
    isLightMonotone: false,
  };
  for (const axis of WALL_DIRS) {
    const vLen = axis.alongX ? d : w;
    const uLen = axis.alongX ? w : d;
    const buf = createSliceBuffers(uLen * h);
    for (let v = 0; v < vLen; v += 1) {
      if (!fillSlice(grid, paletteMeta, interiorMask, axis, v, uLen, h, buf)) continue;
      worst = scanSliceWorst(axis, uLen, h, buf, hasTrimArticulation, worst);
    }
  }
  return worst;
};

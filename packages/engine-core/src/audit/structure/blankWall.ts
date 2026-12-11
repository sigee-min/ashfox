import type { CardinalFacing } from "../../project/structure/contract";
import type { StructureGrid } from "../../compiler/structure/contract";
import { collectBeltCourseLevels } from "../../compiler/structure/mesh/subvoxelTrim";
import { detectBlankGable } from "./blankGable";
import { isExteriorAir } from "./enclosure";
import type { PaletteStateMeta } from "./paletteMeta";

export interface BlankWallSummary {
  readonly exceeded: boolean;
  readonly area: number;
  readonly rectArea: number;
  readonly rectW: number;
  readonly rectH: number;
  readonly direction: CardinalFacing;
  readonly material: string;
  readonly isLightMonotone: boolean;
  readonly isBlankGable?: boolean;
}

interface WallDirAxis {
  readonly dir: CardinalFacing;
  readonly ox: number;
  readonly oz: number;
  readonly alongX: boolean;
}

const WALL_DIRS: readonly WallDirAxis[] = [
  { dir: "north", ox: 0, oz: -1, alongX: true },
  { dir: "south", ox: 0, oz: 1, alongX: true },
  { dir: "east", ox: 1, oz: 0, alongX: false },
  { dir: "west", ox: -1, oz: 0, alongX: false },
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
  plaster_white: "plaster",
  plaster_cream: "plaster",
  white_concrete: "white_concrete",
  smooth_quartz: "white_concrete",
  stone_bricks: "stone_bricks",
  mossy_stone_bricks: "stone_bricks",
  cobblestone: "cobblestone",
  mossy_cobblestone: "cobblestone",
  deepslate_bricks: "deepslate",
  deepslate_tiles: "deepslate",
};

const LIGHT_MONOTONE_GROUPS = new Set([
  "plaster",
  "white_concrete",
  "light_gray_concrete",
  "terracotta",
]);

const classifySurface = (
  side: string,
): { readonly group: string; readonly isLight: boolean } => {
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
  if (!desc.solidOpaque || desc.framing || desc.light || meta.isOpening)
    return null;
  if (!isExteriorAir(grid, outdoorMask, x + axis.ox, y, z + axis.oz))
    return null;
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
  row: number;
  left: number;
}

interface RectRuleCtx {
  readonly isLight: boolean;
  readonly hasOpening: boolean;
  readonly compArea: number;
  readonly hasTrimArticulation: boolean;
}

interface CompBounds {
  readonly minU: number;
  readonly maxU: number;
  readonly minY: number;
  readonly maxY: number;
  readonly area: number;
  readonly hasOpening: boolean;
  readonly cells: readonly number[];
}

interface SliceBuffers {
  readonly groups: string[];
  readonly isLight: Uint8Array;
  readonly nearOpen: Uint8Array;
  readonly seen: Uint8Array;
  readonly compMask: Uint8Array;
  readonly heights: Int32Array;
  readonly stackL: Int32Array;
  readonly stackH: Int32Array;
}

const createSliceBuffers = (uLen: number, h: number): SliceBuffers => {
  const len = uLen * h;
  return {
    groups: new Array<string>(len).fill(""),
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
  const cell = readBlankCellGroup(
    grid,
    paletteMeta,
    outdoorMask,
    axis,
    x,
    y,
    z,
  );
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
  outdoorMask: Uint8Array,
  axis: WallDirAxis,
  v: number,
  uLen: number,
  h: number,
  buf: SliceBuffers,
  beltYSet: ReadonlySet<number>,
): boolean => {
  buf.groups.fill("");
  buf.isLight.fill(0);
  buf.nearOpen.fill(0);
  buf.seen.fill(0);
  let any = false;
  for (let y = 1; y < h; y += 1) {
    if (beltYSet.has(y)) continue;
    for (let u = 0; u < uLen; u += 1) {
      if (
        fillSliceCell(grid, paletteMeta, outdoorMask, axis, v, u, y, uLen, buf)
      )
        any = true;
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

const floodComponent = (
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

const isBlankViolation = (
  rule: RectRuleCtx,
  rect: { readonly area: number; readonly w: number; readonly h: number },
): boolean => {
  const { isLight, hasOpening, compArea, hasTrimArticulation } = rule;
  if (rect.w < 4 || rect.h < 3) return false;
  if (
    hasTrimArticulation &&
    rect.h <= 5 &&
    rect.area <= 44 &&
    (compArea <= 44 || hasOpening)
  ) {
    return false;
  }
  if (isLight) return rect.area >= 30 || (!hasOpening && compArea >= 40);
  return (rect.h >= 4 && rect.area >= 32) || (!hasOpening && compArea >= 46);
};

const canComponentViolate = (comp: CompBounds, isLight: boolean): boolean => {
  const bboxW = comp.maxU - comp.minU + 1;
  const bboxH = comp.maxY - comp.minY + 1;
  if (bboxW < 4 || bboxH < 3) return false;
  return comp.area >= (isLight ? 30 : 32);
};

const isBetterRect = (cand: RectBest, best: RectBest): boolean =>
  cand.area !== best.area
    ? cand.area > best.area
    : cand.row === best.row &&
      (cand.left < best.left || (cand.left === best.left && cand.w < best.w));

const recordRectCandidate = (
  cand: RectBest,
  rule: RectRuleCtx,
  violating: RectBest,
  qualified: RectBest,
): void => {
  if (cand.w < 4 || cand.h < 3) return;
  if (isBetterRect(cand, qualified)) Object.assign(qualified, cand);
  if (isBetterRect(cand, violating) && isBlankViolation(rule, cand))
    Object.assign(violating, cand);
};

const scanHistogramBest = (
  buf: SliceBuffers,
  bboxW: number,
  row: number,
  rule: RectRuleCtx,
  violating: RectBest,
  qualified: RectBest,
): void => {
  const { heights, stackL, stackH } = buf;
  let top = 0;
  for (let u = 0; u <= bboxW; u += 1) {
    const curH = u < bboxW ? heights[u]! : 0;
    let start = u;
    while (top > 0 && stackH[top - 1]! > curH) {
      top -= 1;
      const left = stackL[top]!;
      const rw = u - left;
      const rh = stackH[top]!;
      recordRectCandidate(
        { area: rw * rh, w: rw, h: rh, row, left },
        rule,
        violating,
        qualified,
      );
      start = left;
    }
    if (curH > 0 && (top === 0 || stackH[top - 1]! < curH)) {
      stackL[top] = start;
      stackH[top] = curH;
      top += 1;
    }
  }
};

const setMaskCells = (
  mask: Uint8Array,
  cells: readonly number[],
  value: number,
): void => {
  for (const idx of cells) mask[idx] = value;
};

const findComponentRect = (
  buf: SliceBuffers,
  comp: CompBounds,
  uLen: number,
  rule: RectRuleCtx,
): { readonly area: number; readonly w: number; readonly h: number } => {
  const bboxW = comp.maxU - comp.minU + 1;
  const { heights } = buf;
  heights.fill(0, 0, bboxW);
  const violating: RectBest = { area: 0, w: 0, h: 0, row: -1, left: 0 };
  const qualified: RectBest = { area: 0, w: 0, h: 0, row: -1, left: 0 };
  setMaskCells(buf.compMask, comp.cells, 1);
  for (let y = comp.minY; y <= comp.maxY; y += 1) {
    const row = y * uLen + comp.minU;
    for (let u = 0; u < bboxW; u += 1)
      heights[u] = buf.compMask[row + u] ? heights[u]! + 1 : 0;
    scanHistogramBest(buf, bboxW, y, rule, violating, qualified);
  }
  setMaskCells(buf.compMask, comp.cells, 0);
  return violating.area > 0 ? violating : qualified;
};

const scoreCandidate = (cand: BlankWallSummary): number =>
  (cand.exceeded ? 10_000 : 0) +
  (cand.isBlankGable ? 1_500 : 0) +
  (cand.isLightMonotone ? 500 : 0) +
  cand.rectArea * 10 +
  cand.area;

interface BlankEvalCtx {
  readonly grid: StructureGrid;
  readonly paletteMeta: readonly PaletteStateMeta[];
  readonly axis: WallDirAxis;
  readonly v: number;
  readonly uLen: number;
  readonly buf: SliceBuffers;
  readonly hasTrimArticulation: boolean;
  readonly articulatedSet: ReadonlySet<string>;
  readonly beltYSet: ReadonlySet<number>;
}

const evaluateBlankComponent = (
  c: BlankEvalCtx,
  comp: CompBounds,
  isLight: boolean,
  material: string,
): BlankWallSummary => {
  const g = detectBlankGable(
    c.grid,
    c.paletteMeta,
    c.axis,
    c.v,
    c.uLen,
    c.buf.nearOpen,
    comp.minY,
    comp.maxY,
    comp.cells,
    c.articulatedSet,
  );
  const rule = {
    isLight,
    hasOpening: comp.hasOpening,
    compArea: comp.area,
    hasTrimArticulation: c.hasTrimArticulation,
  };
  const rect = canComponentViolate(comp, isLight)
    ? findComponentRect(c.buf, comp, c.uLen, rule)
    : { area: 0, w: 0, h: 0 };
  const rectBad = isBlankViolation(rule, rect);
  const useG = g !== null && g.area > rect.area;
  return {
    exceeded: rectBad || g !== null,
    area: useG ? g.area : comp.area,
    rectArea: useG ? g.area : rect.area,
    rectW: useG ? g.w : rect.w,
    rectH: useG ? g.h : rect.h,
    direction: c.axis.dir,
    material,
    isLightMonotone: isLight,
    ...(g !== null ? { isBlankGable: true } : {}),
  };
};

const scanSliceWorst = (
  c: BlankEvalCtx,
  h: number,
  worst: BlankWallSummary,
): BlankWallSummary => {
  let best = worst;
  for (let i = c.uLen; i < c.uLen * h; i += 1) {
    if (!c.buf.groups[i] || c.buf.seen[i] === 1) continue;
    const isLight = c.buf.isLight[i] === 1;
    const material = c.buf.groups[i]!;
    const comp = floodComponent(i, c.uLen, h, c.buf);
    const cand = evaluateBlankComponent(c, comp, isLight, material);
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
  outdoorMask: Uint8Array,
  trimCount = 0,
  articulatedGables?: readonly string[],
): BlankWallSummary => {
  const hasTrimArticulation = trimCount >= 20;
  const articulatedSet = new Set(articulatedGables ?? []);
  const beltYSet = hasTrimArticulation
    ? new Set(collectBeltCourseLevels(grid))
    : new Set<number>();
  const [w, h, d] = grid.size;
  let worst: BlankWallSummary = {
    exceeded: false,
    area: 0,
    rectArea: 0,
    rectW: 0,
    rectH: 0,
    direction: "north",
    material: "none",
    isLightMonotone: false,
  };
  for (const axis of WALL_DIRS) {
    const vLen = axis.alongX ? d : w;
    const uLen = axis.alongX ? w : d;
    const buf = createSliceBuffers(uLen, h);
    for (let v = 0; v < vLen; v += 1) {
      if (
        !fillSlice(
          grid,
          paletteMeta,
          outdoorMask,
          axis,
          v,
          uLen,
          h,
          buf,
          beltYSet,
        )
      )
        continue;
      worst = scanSliceWorst(
        {
          grid,
          paletteMeta,
          axis,
          v,
          uLen,
          buf,
          hasTrimArticulation,
          articulatedSet,
          beltYSet,
        },
        h,
        worst,
      );
    }
  }
  return worst;
};

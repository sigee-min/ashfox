import { planeRows, type BrickField } from '../../compiler/structure/bricks';
import type { CardinalFacing } from '../../project/structure/contract';
import type { GableCellKey, StructureGrid } from '../../compiler/structure/contract';
import { collectBeltCourseLevels } from '../../compiler/structure/mesh/subvoxel';
import { detectBlankGable } from './blankGable';
import {
  WALL_DIRS,
  createSliceBuffers,
  fillSlice,
  floodComponent,
  type WallDirAxis,
  type CompBounds,
  type SliceBuffers,
} from './blankSlice';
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
  readonly isBlankGable?: boolean;
}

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

const isBlankViolation = (
  rule: RectRuleCtx,
  rect: { readonly area: number; readonly w: number; readonly h: number },
): boolean => {
  const { isLight, hasOpening, compArea, hasTrimArticulation } = rule;
  if (rect.w < 4 || rect.h < 3) return false;
  if (hasTrimArticulation && rect.h <= 5 && rect.area <= 44 && (compArea <= 44 || hasOpening)) {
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
  if (isBetterRect(cand, violating) && isBlankViolation(rule, cand)) Object.assign(violating, cand);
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
      recordRectCandidate({ area: rw * rh, w: rw, h: rh, row, left }, rule, violating, qualified);
      start = left;
    }
    if (curH > 0 && (top === 0 || stackH[top - 1]! < curH)) {
      stackL[top] = start;
      stackH[top] = curH;
      top += 1;
    }
  }
};

const setMaskCells = (mask: Uint8Array, cells: readonly number[], value: number): void => {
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
    for (let u = 0; u < bboxW; u += 1) heights[u] = buf.compMask[row + u] ? heights[u]! + 1 : 0;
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

interface BlankScanCtx {
  readonly grid: StructureGrid;
  readonly paletteMeta: readonly PaletteStateMeta[];
  readonly outdoorMask: BrickField;
  readonly hasTrimArticulation: boolean;
  readonly articulatedSet: ReadonlySet<GableCellKey>;
  readonly beltYSet: ReadonlySet<number>;
}

interface BlankEvalCtx extends BlankScanCtx {
  readonly axis: WallDirAxis;
  readonly v: number;
  readonly uLen: number;
  readonly buf: SliceBuffers;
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

const scanSliceWorst = (c: BlankEvalCtx, h: number, worst: BlankWallSummary): BlankWallSummary => {
  let best = worst;
  for (const i of c.buf.active) {
    if (!c.buf.groups[i] || c.buf.seen[i] === 1) continue;
    const isLight = c.buf.isLight[i] === 1;
    const material = c.buf.groups[i]!;
    const comp = floodComponent(i, c.uLen, h, c.buf);
    const cand = evaluateBlankComponent(c, comp, isLight, material);
    if (scoreCandidate(cand) > scoreCandidate(best)) best = cand;
  }
  return best;
};

const scanElevation = (
  c: BlankScanCtx,
  axis: WallDirAxis,
  worst: BlankWallSummary,
): BlankWallSummary => {
  const { grid, paletteMeta, outdoorMask, beltYSet } = c;
  const [w, h, d] = grid.size;
  const vLen = axis.alongX ? d : w;
  const uLen = axis.alongX ? w : d;
  const buf = createSliceBuffers(uLen, h);
  const rows = planeRows(grid.voxels, axis.alongX ? [2, 0, 1] : [0, 2, 1]);
  let best = worst;
  for (let v = 0; v < vLen; v += 1) {
    if (!fillSlice(grid, paletteMeta, outdoorMask, axis, v, uLen, h, buf, beltYSet, rows)) continue;
    best = scanSliceWorst({ ...c, axis, v, uLen, buf }, h, best);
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
  outdoorMask: BrickField,
  trimCount = 0,
  articulatedGables?: readonly GableCellKey[],
): BlankWallSummary => {
  const hasTrimArticulation = trimCount >= 20;
  const articulatedSet = new Set(articulatedGables ?? []);
  const beltYSet = hasTrimArticulation ? new Set(collectBeltCourseLevels(grid)) : new Set<number>();
  const c: BlankScanCtx = {
    grid,
    paletteMeta,
    outdoorMask,
    hasTrimArticulation,
    articulatedSet,
    beltYSet,
  };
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
    worst = scanElevation(c, axis, worst);
  }
  return worst;
};

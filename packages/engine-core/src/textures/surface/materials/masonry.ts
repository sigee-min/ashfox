import { smoothstep } from '@ashfox/internal-contracts';
import {
  edgeDist,
  evalVoronoiGrid,
  getVoronoiGrid,
  signedHash,
  wrapIdx,
  type MaterialContext,
  type VoronoiOut,
} from './shared';
import { compose, masonry, type Geometry } from './compose';

interface MasonryParams {
  readonly cols: number;
  readonly rows: number;
  readonly stagger: number;
  readonly bevel: number;
  readonly jointDepth: number;
  readonly widthPx: number;
}

const vor: VoronoiOut = { f1Sq: 0, f2Sq: 0, f1: 0, edge: 0, cellHash: 0, cellHash2: 0 };
const sampleCobbleTile = (
  u: number,
  v: number,
  p: MasonryParams,
  { size, seed }: MaterialContext,
): Geometry => {
  const cells = Math.max(5, Math.round(p.cols * 1.2)) | 1;
  evalVoronoiGrid(u, v, getVoronoiGrid(cells, cells, 0.72, seed, true), vor, true);
  const span = size / cells;
  const distance = vor.edge * 0.78 + Math.max(0, 1 - vor.f1 * 1.38) * 0.24;
  const dome = Math.max(0, 1 - vor.f1 * vor.f1 * 1.55);
  return {
    edge: (distance - Math.max(0.036, Math.min(0.2, p.widthPx / span / 1.08))) * span * 0.5,
    bevel: p.bevel * span,
    elevation: 0.34 + dome * 0.19,
    floor: 0.34 - 0.285 * p.jointDepth,
    unit: vor.cellHash * 2 - 1,
    grain: vor.cellHash2 * 2 - 1,
  };
};

export const sampleCoursedUnit = (
  u: number,
  v: number,
  p: MasonryParams,
  { size, seed }: MaterialContext,
): Geometry => {
  const y = v * p.rows;
  const row = wrapIdx(Math.floor(y), p.rows);
  const x = u * p.cols + p.stagger * (row % 2);
  const col = wrapIdx(Math.floor(x), p.cols);
  const dx = edgeDist(x) / p.cols;
  const dy = edgeDist(y) / p.rows;
  const span = size / (dx < dy ? p.cols : p.rows);
  // Keep rotated borders identical without folding all four 2x2 cells onto one seed.
  const interior =
    p.stagger === 0
      ? smoothstep(
          Math.min(10, size * 0.05),
          Math.max(12, size * 0.07),
          size * Math.min(edgeDist(u), edgeDist(v)),
        )
      : 1;
  return {
    edge: size * Math.min(dx, dy) - Math.min(0.45 * span, p.widthPx * 0.5),
    bevel: p.bevel * span,
    elevation: 0.46,
    floor: 0.36 - 0.305 * p.jointDepth,
    unit: interior * signedHash(col, row, seed + 41),
    grain: interior * signedHash(col, row, seed + 83),
  };
};

export const buildMasonry = (p: MasonryParams, ctx: MaterialContext) => {
  if (p.bevel >= 0.11)
    return compose(ctx, true, { ...masonry, rise: 0.31, variation: 0.025, joint: 0.9 }, (u, v) =>
      sampleCobbleTile(u, v, p, ctx),
    );
  const grid = ctx.masonryCap ? { ...p, rows: p.cols, stagger: 0 } : p;
  return compose(ctx, grid.cols === grid.rows && grid.stagger === 0, masonry, (u, v) =>
    sampleCoursedUnit(u, v, grid, ctx),
  );
};

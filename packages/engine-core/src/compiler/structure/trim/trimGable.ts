import type { CardinalFacing } from '../../../project/structure/contract';
import { CARDINALS, OPPOSITE } from '../gridQuery';
import { emitRuns } from '../mesh/greedyMask';
import { OUTWARD } from '../mesh/subvoxelTrim';
import { DIR_BIT, emitOutwardBox, trimSolid, trimVox, type TrimCtx, type V3 } from './trimEaves';
import {
  emitGableTrussFraming,
  hasClearGableFace,
  type GableOpeningRect,
  type GableRow,
  type GableTriangle,
} from './trimGableTruss';
import { resolveTrimProfileAt, type TrimProfile } from './trimProfile';

interface RawGableRow extends GableRow {
  readonly hasOpening: boolean;
  readonly clearCount: number;
}

const MASONRY_SURFACES = new Set([
  'stone_bricks',
  'mossy_stone_bricks',
  'cobblestone',
  'mossy_cobblestone',
  'bricks',
  'deepslate_bricks',
  'deepslate_tiles',
  'polished_deepslate',
  'chiseled_stone_bricks',
  'polished_andesite',
  'smooth_stone',
  'stone',
  'tuff',
  'weathered_stone',
  'red_nether_bricks',
  'terracotta',
  'red_terracotta',
]);

const isOpeningCell = (t: TrimCtx, x: number, y: number, z: number): boolean => {
  const st = trimVox(t, x, y, z);
  if (st <= 0) return false;
  const desc = t.ctx.descriptors[st];
  if (!desc) return false;
  return (
    desc.shape === 'pane' ||
    desc.shape === 'door' ||
    desc.shape === 'trapdoor' ||
    desc.shape === 'fence' ||
    desc.side.includes('glass') ||
    desc.side === 'iron_bars'
  );
};

const isSlopeAt = (t: TrimCtx, x: number, y: number, z: number): boolean => {
  const [w, h, d] = t.ctx.grid.size;
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return false;
  const st = trimVox(t, x, y, z);
  if (st <= 0) return false;
  const shape = t.ctx.descriptors[st]?.shape;
  return shape === 'stair' || shape === 'slab';
};

const hasRoofSlopeFlank = (
  t: TrimCtx,
  ax: boolean,
  v: number,
  ov: number,
  u: number,
  y: number,
): boolean => {
  const x = ax ? u : v;
  const z = ax ? v : u;
  if (isSlopeAt(t, x, y, z) || isSlopeAt(t, x, y + 1, z)) return true;
  const ox = ax ? u : v + ov;
  const oz = ax ? v + ov : u;
  return isSlopeAt(t, ox, y, oz) || isSlopeAt(t, ox, y + 1, oz);
};

const isWallTileMasonry = (t: TrimCtx, x: number, y: number, z: number): boolean => {
  const st = trimVox(t, x, y, z);
  if (st <= 0) return false;
  const side = t.ctx.descriptors[st]?.side;
  return side !== undefined && MASONRY_SURFACES.has(side);
};

const classifyGableRow = (
  t: TrimCtx,
  ax: boolean,
  v: number,
  ox: number,
  oz: number,
  y: number,
  u0: number,
  u1: number,
): RawGableRow | null => {
  let [clearCount, hasOpening] = [0, false];
  for (let u = u0; u <= u1; u += 1) {
    if (hasClearGableFace(t, ax ? u : v, y, ax ? v : u, ox, oz)) clearCount += 1;
    else hasOpening = true;
  }
  return clearCount > 0 ? { y, u0, u1, hasOpening, clearCount } : null;
};

const collectSliceGableRows = (
  t: TrimCtx,
  dir: CardinalFacing,
  ax: boolean,
  v: number,
  uLen: number,
  y: number,
): RawGableRow[] => {
  const [ox, oz] = OUTWARD[dir];
  const ov = ax ? oz : ox;
  const rows: RawGableRow[] = [];
  const isRunCell = (u: number): boolean => {
    const [x, z] = [ax ? u : v, ax ? v : u];
    return (
      hasClearGableFace(t, x, y, z, ox, oz) ||
      (trimVox(t, x + ox, y, z + oz) <= 0 && isOpeningCell(t, x, y, z))
    );
  };
  emitRuns(0, uLen, isRunCell, (u0, u1) => {
    const flanked =
      hasRoofSlopeFlank(t, ax, v, ov, u0 - 1, y) && hasRoofSlopeFlank(t, ax, v, ov, u1 + 1, y);
    const row = flanked ? classifyGableRow(t, ax, v, ox, oz, y, u0, u1) : null;
    if (row) rows.push(row);
    return 0;
  });
  return rows;
};

const countRowMasonry = (t: TrimCtx, ax: boolean, v: number, r: RawGableRow) => {
  let [masonry, total] = [0, 0];
  for (let u = r.u0; u <= r.u1; u += 1) {
    const [x, z] = [ax ? u : v, ax ? v : u];
    if (!trimSolid(t, x, r.y, z)) continue;
    total += 1;
    if (isWallTileMasonry(t, x, r.y, z)) masonry += 1;
  }
  return { masonry, total };
};

const isMasonryTriangle = (
  t: TrimCtx,
  ax: boolean,
  v: number,
  rows: readonly RawGableRow[],
): boolean => {
  let [masonry, total] = [0, 0];
  for (const r of rows) {
    const c = countRowMasonry(t, ax, v, r);
    masonry += c.masonry;
    total += c.total;
  }
  return total > 0 && masonry * 2 >= total;
};

const buildTriangleFromRows = (
  t: TrimCtx,
  dir: CardinalFacing,
  ax: boolean,
  v: number,
  rows: readonly RawGableRow[],
): { readonly tri: GableTriangle; readonly hasOpening: boolean } => ({
  tri: {
    dir,
    v,
    ax,
    yBase: rows[0]!.y,
    yApex: rows[rows.length - 1]!.y,
    uBase0: rows[0]!.u0,
    uBase1: rows[0]!.u1,
    rows,
    masonryWall: isMasonryTriangle(t, ax, v, rows),
  },
  hasOpening: rows.some((r) => r.hasOpening),
});

const extendGableChain = (
  rowsByY: readonly RawGableRow[][],
  maxY: number,
  start: RawGableRow,
  used: Set<string>,
): RawGableRow[] => {
  const chain: RawGableRow[] = [start];
  let prev = start;
  for (let ny = start.y + 1; ny < maxY - 1; ny += 1) {
    const match = (rowsByY[ny] ?? []).find(
      (cand) =>
        !used.has(`${ny}:${cand.u0}:${cand.u1}`) &&
        Math.min(prev.u1, cand.u1) >= Math.max(prev.u0, cand.u0) &&
        cand.u1 - cand.u0 <= prev.u1 - prev.u0 + 1,
    );
    if (!match) break;
    used.add(`${ny}:${match.u0}:${match.u1}`);
    chain.push(match);
    prev = match;
  }
  return chain;
};

const scanSliceGables = (
  t: TrimCtx,
  dir: CardinalFacing,
  v: number,
  uLen: number,
): readonly { readonly tri: GableTriangle; readonly hasOpening: boolean }[] => {
  const ax = dir === 'north' || dir === 'south';
  const rowsByY: RawGableRow[][] = [];
  for (let y = 1; y < t.ctx.maxY - 1; y += 1) {
    rowsByY[y] = collectSliceGableRows(t, dir, ax, v, uLen, y);
  }
  const used = new Set<string>();
  const found: { readonly tri: GableTriangle; readonly hasOpening: boolean }[] = [];
  for (let y = 1; y < t.ctx.maxY - 1; y += 1) {
    for (const start of rowsByY[y] ?? []) {
      const key = `${y}:${start.u0}:${start.u1}`;
      if (used.has(key) || start.u1 - start.u0 + 1 < 3) continue;
      used.add(key);
      const chain = extendGableChain(rowsByY, t.ctx.maxY, start, used);
      const topSpan = chain[chain.length - 1]!;
      if (chain.length >= 2 && topSpan.u1 - topSpan.u0 <= start.u1 - start.u0) {
        found.push(buildTriangleFromRows(t, dir, ax, v, chain));
      }
    }
  }
  return found;
};

const emitGablePaneAndMullions = (
  t: TrimCtx,
  pos: V3,
  dir: CardinalFacing,
  prof: TrimProfile,
  smp: V3,
): number => {
  const o = prof.slots.opening;
  const backSkip = DIR_BIT[OPPOSITE[dir]];
  const glowTile =
    prof.slots.accent.sconceGlowTile === 'soul_lantern' ? 'soul_lantern' : 'window_glow';
  const paneTile = prof.family === 'scifi' ? 'scifi_led_cyan' : glowTile;
  const glassLayer = prof.family === 'modern' ? 'opaque' : 'emissive';
  const mTile = o.mullionTile;
  return (
    emitOutwardBox(
      t,
      pos,
      dir,
      [0, 0.85, 2.8, 13.2, 2.5, 13.5, paneTile, backSkip, glassLayer],
      smp,
    ) +
    emitOutwardBox(t, pos, dir, [0.85, 1.65, 7.3, 8.7, 2.5, 13.5, mTile, backSkip], smp) +
    emitOutwardBox(t, pos, dir, [0.85, 1.65, 2.8, 13.2, 7.3, 8.7, mTile, backSkip], smp)
  );
};

const emitGableFrameAndSill = (
  t: TrimCtx,
  pos: V3,
  dir: CardinalFacing,
  prof: TrimProfile,
  smp: V3,
): number => {
  const o = prof.slots.opening;
  const backSkip = DIR_BIT[OPPOSITE[dir]];
  return (
    emitOutwardBox(t, pos, dir, [0, 2.2, 1.2, 3.0, 2.0, 14.2, o.jambTile, backSkip], smp) +
    emitOutwardBox(t, pos, dir, [0, 2.2, 13.0, 14.8, 2.0, 14.2, o.jambTile, backSkip], smp) +
    emitOutwardBox(t, pos, dir, [0, 2.6, 0.8, 15.2, 13.5, 15.8, o.headerTile, backSkip], smp) +
    emitOutwardBox(t, pos, dir, [0, 2.8, 0.8, 15.2, 0.5, 2.5, o.sillTile, backSkip], smp)
  );
};

const emitGableShutterWing = (
  t: TrimCtx,
  pos: V3,
  dir: CardinalFacing,
  u0: number,
  u1: number,
  prof: TrimProfile,
  smp: V3,
): number => {
  const eave = prof.slots.crown.eaveTile;
  const trim = prof.slots.opening.jambTile;
  const backSkip = DIR_BIT[OPPOSITE[dir]];
  return (
    emitOutwardBox(t, pos, dir, [0, 1.4, u0, u1, 2.2, 13.8, eave, backSkip], smp) +
    emitOutwardBox(t, pos, dir, [1.4, 2.0, u0 + 0.4, u1 - 0.4, 4.2, 5.4, trim, backSkip], smp) +
    emitOutwardBox(t, pos, dir, [1.4, 2.0, u0 + 0.4, u1 - 0.4, 10.6, 11.8, trim, backSkip], smp)
  );
};

const emitGableWindowAssembly = (
  t: TrimCtx,
  ax: boolean,
  fixed: number,
  gy: number,
  uMid: number,
  dir: CardinalFacing,
  withShutters: boolean,
  prof: TrimProfile,
): number => {
  const [ox, oz] = OUTWARD[dir];
  const at = (u: number): V3 => [ax ? u : fixed, gy, ax ? fixed : u];
  const pos = at(uMid);
  const smp: V3 = [pos[0] + ox, gy, pos[2] + oz];
  let count =
    emitGablePaneAndMullions(t, pos, dir, prof, smp) +
    emitGableFrameAndSill(t, pos, dir, prof, smp);
  if (!withShutters || prof.family !== 'medieval') return count;
  const left = at(uMid - 1);
  const right = at(uMid + 1);
  if (hasClearGableFace(t, left[0], gy, left[2], ox, oz)) {
    count += emitGableShutterWing(t, left, dir, 9.5, 15.8, prof, [left[0] + ox, gy, left[2] + oz]);
  }
  if (hasClearGableFace(t, right[0], gy, right[2], ox, oz)) {
    count += emitGableShutterWing(t, right, dir, 0.2, 6.5, prof, [
      right[0] + ox,
      gy,
      right[2] + oz,
    ]);
  }
  return count;
};

const emitGableLouverVent = (
  t: TrimCtx,
  ax: boolean,
  fixed: number,
  gy: number,
  uMid: number,
  dir: CardinalFacing,
  prof: TrimProfile,
): number => {
  const [ox, oz] = OUTWARD[dir];
  const pos: V3 = [ax ? uMid : fixed, gy, ax ? fixed : uMid];
  const smp: V3 = [pos[0] + ox, gy, pos[2] + oz];
  const backSkip = DIR_BIT[OPPOSITE[dir]];
  const slatTile = prof.slots.crown.eaveTile;
  let count =
    emitGableFrameAndSill(t, pos, dir, prof, smp) +
    emitOutwardBox(t, pos, dir, [0, 0.75, 2.8, 13.2, 2.4, 13.6, 'black_concrete', backSkip], smp);
  for (const sy of [3.4, 6.2, 9.0, 11.6]) {
    count += emitOutwardBox(
      t,
      pos,
      dir,
      [0.75, 1.8, 2.8, 13.2, sy, sy + 1.3, slatTile, backSkip],
      smp,
    );
  }
  return count;
};

const pickGableFeatureCell = (
  t: TrimCtx,
  g: GableTriangle,
): { readonly row: GableRow; readonly uMid: number; readonly useWindow: boolean } | null => {
  const [ox, oz] = OUTWARD[g.dir];
  const targetIdx = Math.min(g.rows.length - 1, Math.max(0, Math.floor(g.rows.length * 0.35)));
  const candidates = [g.rows[targetIdx]!, ...g.rows];
  for (const row of candidates) {
    const span = row.u1 - row.u0 + 1;
    if (span < 3) continue;
    const uMid = Math.floor((row.u0 + row.u1) / 2);
    const cx = g.ax ? uMid : g.v;
    const cz = g.ax ? g.v : uMid;
    if (!hasClearGableFace(t, cx, row.y, cz, ox, oz)) continue;
    return { row, uMid, useWindow: span >= 5 && g.rows.length >= 3 };
  }
  return null;
};

const rowSpanOpen = (
  isAuthored: (u: number, y: number) => boolean,
  u0: number,
  u1: number,
  y: number,
): boolean => {
  for (let u = u0; u <= u1; u += 1) if (!isAuthored(u, y)) return false;
  return true;
};

const scanAuthoredGableRect = (
  u0: number,
  uMax: number,
  y0: number,
  yApex: number,
  isAuthored: (u: number, y: number) => boolean,
  seen: Set<string>,
): GableOpeningRect => {
  let u1 = u0;
  while (u1 + 1 <= uMax && isAuthored(u1 + 1, y0)) u1 += 1;
  let y1 = y0;
  while (y1 + 1 <= yApex && rowSpanOpen(isAuthored, u0, u1, y1 + 1)) y1 += 1;
  for (let yy = y0; yy <= y1; yy += 1) {
    for (let uu = u0; uu <= u1; uu += 1) seen.add(`${uu}:${yy}`);
  }
  return { u0, u1, y0, y1, authored: true };
};

const collectGridGableOpenings = (t: TrimCtx, g: GableTriangle): GableOpeningRect[] => {
  const rects: GableOpeningRect[] = [];
  for (const op of t.ctx.grid.openings) {
    const sameWall = op.wall === g.dir && (g.ax ? op.from[2] : op.from[0]) === g.v;
    if (!sameWall || op.to[1] < g.yBase || op.from[1] > g.yApex) continue;
    rects.push({
      u0: g.ax ? op.from[0] : op.from[2],
      u1: g.ax ? op.to[0] : op.to[2],
      y0: op.from[1],
      y1: op.to[1],
      authored: true,
    });
  }
  return rects;
};

const collectGableOpenings = (t: TrimCtx, g: GableTriangle): readonly GableOpeningRect[] => {
  const rects = collectGridGableOpenings(t, g);
  const seen = new Set<string>();
  const isAuthored = (u: number, y: number) =>
    isOpeningCell(t, g.ax ? u : g.v, y, g.ax ? g.v : u) && !isRectMatch(rects, u, y);
  for (const row of g.rows) {
    for (let u = row.u0; u <= row.u1; u += 1) {
      if (seen.has(`${u}:${row.y}`) || !isAuthored(u, row.y)) continue;
      rects.push(scanAuthoredGableRect(u, row.u1, row.y, g.yApex, isAuthored, seen));
    }
  }
  return rects;
};

const isRectMatch = (rects: readonly GableOpeningRect[], u: number, y: number): boolean =>
  rects.some((r) => u >= r.u0 && u <= r.u1 && y >= r.y0 && y <= r.y1);

const emitSingleGable = (
  t: TrimCtx,
  g: GableTriangle,
  hasOpening: boolean,
  articulatedGables?: Set<string>,
): number => {
  const uMidBase = Math.floor((g.uBase0 + g.uBase1) / 2);
  const px = g.ax ? uMidBase : g.v;
  const pz = g.ax ? g.v : uMidBase;
  const prof = resolveTrimProfileAt(t.ctx.grid, px, g.yBase, pz, t.profile);
  const openings = [...collectGableOpenings(t, g)];
  const feature = hasOpening || openings.length > 0 ? null : pickGableFeatureCell(t, g);
  const exclusions = [...openings];
  if (feature) {
    openings.push({ u0: feature.uMid, u1: feature.uMid, y0: feature.row.y, y1: feature.row.y });
    const pad = feature.useWindow && prof.family === 'medieval' ? 1 : 0;
    exclusions.push({
      u0: feature.uMid - pad,
      u1: feature.uMid + pad,
      y0: feature.row.y,
      y1: feature.row.y,
    });
  }
  let count = emitGableTrussFraming(t, g, prof, openings, exclusions);
  if (feature) {
    count += feature.useWindow
      ? emitGableWindowAssembly(
          t,
          g.ax,
          g.v,
          feature.row.y,
          feature.uMid,
          g.dir,
          feature.row.u1 - feature.row.u0 + 1 >= 5,
          prof,
        )
      : emitGableLouverVent(t, g.ax, g.v, feature.row.y, feature.uMid, g.dir, prof);
  }
  if (count > 0 && articulatedGables) articulatedGables.add(`${g.dir}:${g.v}`);
  return count;
};

/**
 * Emit king-post/collar-tie/diagonal truss framing plus centered attic windows or louver vents
 * across every pitched roof gable triangle on all exterior elevations.
 */
export const emitGableWindows = (t: TrimCtx, articulatedGables?: Set<string>): number => {
  const [w, _h, d] = t.ctx.grid.size;
  let count = 0;
  for (const dir of CARDINALS) {
    const ax = dir === 'north' || dir === 'south';
    const vLen = ax ? d : w;
    const uLen = ax ? w : d;
    for (let v = 0; v < vLen; v += 1) {
      for (const item of scanSliceGables(t, dir, v, uLen)) {
        count += emitSingleGable(t, item.tri, item.hasOpening, articulatedGables);
      }
    }
  }
  return count;
};

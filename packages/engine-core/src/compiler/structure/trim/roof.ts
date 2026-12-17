import type { Vec3 } from '../../../model/identity';
import { type CardinalFacing } from '../../../project/structure/contract';
import { isInteriorRoomAirCell } from '../interior/volume';
import { emitRuns, type MeshCtx, type NonFullScratch } from '../mesh/lighting';
import {
  buildOrientedPrismQuads,
  chimneyCapSpecs,
  collectBeltCourseLevels,
  slabBoxSpec,
  type LocalBoxSpec,
} from '../mesh/subvoxel';
import {
  CARDINALS,
  OPPOSITE,
  OUTWARD,
  PERP_DIRS,
  gableCellKey,
  nativeVoxelAt,
  openingsAt,
} from '../spatial';
import { packVoxelKey } from '../tiles';
import { EAVE_BOARDS, type TrimProfile } from './profile';
import {
  DIR_BIT,
  emitCornerQuoins,
  emitFacadeAccents,
  emitOutwardBox,
  emitCornerPilasters,
  emitFloorBeltCourses,
  emitJettyCorbels,
  emitPlinthCourses,
  emitStructureTrimBox,
  emitTrimBox,
  emitTrimSpecs,
  emitTrimStrip,
  hasRoofSlopeFlank,
  indexTrimCandidates,
  orderedRows,
  resolveStructureTrimProfile,
  resolveTrimProfileAt,
  splitTrimRun,
  trimSolid,
  trimVox,
  structureStrutEmitter,
  type StripSpec,
  type TrimBoxEmitter,
  type TrimStrutEmitter,
  type RoofCandidates,
  type Span,
  type TrimCtx,
  type V3,
} from './base';
import { emitEntryCanopies, emitTimberBayFraming, emitWindowAndDoorTrims } from './openings';
export {
  resolveStructureTrimProfile,
  resolveTrimProfileAt,
  type TrimCtx,
  type TrimOrientedQuad,
  type V3,
} from './base';

interface GableRow {
  readonly y: number;
  readonly u0: number;
  readonly u1: number;
}

interface GableTriangle {
  readonly dir: CardinalFacing;
  readonly v: number;
  readonly ax: boolean;
  readonly yBase: number;
  readonly yApex: number;
  readonly uBase0: number;
  readonly uBase1: number;
  readonly rows: readonly GableRow[];
  readonly masonryWall: boolean;
}

// Runs are disjoint and ordered by u, so both endpoints increase strictly.
const firstOverlap = (rows: readonly GableRow[], u: number): number => {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid]!.u1 < u) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

const nextRow = <T extends GableRow>(
  rows: readonly T[],
  prev: T,
  used: ReadonlySet<T>,
): T | undefined => {
  for (let i = firstOverlap(rows, prev.u0); i < rows.length; i++) {
    const row = rows[i]!;
    if (row.u0 > prev.u1) break;
    if (!used.has(row) && row.u1 - row.u0 <= prev.u1 - prev.u0 + 1) return row;
  }
  return undefined;
};

interface Suffix<T> {
  readonly row: T;
  readonly apex: T;
  readonly next: Suffix<T> | undefined;
}

const createExtender = <T extends GableRow>(
  rowsByY: ReadonlyMap<number, readonly T[]>,
  maxY: number,
  used: ReadonlySet<T>,
) => {
  const suffixes = new Map<T, Suffix<T>>();
  const extend = (row: T): Suffix<T> => {
    const cached = suffixes.get(row);
    // The first accepted chain touching a cached path follows it to its apex.
    // Once that apex is used, recompute to allow a different overlapping run.
    if (cached && !used.has(cached.apex)) return cached;
    const y = row.y + 1;
    const match = y < maxY - 1 ? nextRow(rowsByY.get(y) ?? [], row, used) : undefined;
    const next = match && extend(match);
    const suffix = { row, apex: next?.apex ?? row, next };
    suffixes.set(row, suffix);
    return suffix;
  };

  return extend;
};

const acceptChain = <T extends GableRow>(candidate: Suffix<T>, used: Set<T>): T[] | undefined => {
  const { row, apex } = candidate;
  if (!candidate.next || apex.u1 - apex.u0 > row.u1 - row.u0) return undefined;
  const chain: T[] = [];
  for (let part: Suffix<T> | undefined = candidate; part; part = part.next) {
    used.add(part.row);
    chain.push(part.row);
  }
  return chain;
};

const collectGableChains = <T extends GableRow>(
  rowsByY: ReadonlyMap<number, readonly T[]>,
  maxY: number,
): T[][] => {
  const used = new Set<T>();
  const extend = createExtender(rowsByY, maxY, used);
  const chains: T[][] = [];
  for (const rows of rowsByY.values()) {
    for (const start of rows) {
      if (used.has(start) || start.u1 - start.u0 < 2) continue;
      const chain = acceptChain(extend(start), used);
      if (chain) chains.push(chain);
    }
  }
  return chains;
};

interface GableOpeningRect {
  readonly u0: number;
  readonly u1: number;
  readonly y0: number;
  readonly y1: number;
  readonly authored: boolean;
}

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
): GableOpeningRect => {
  let u1 = u0;
  while (u1 + 1 <= uMax && isAuthored(u1 + 1, y0)) u1 += 1;
  let y1 = y0;
  while (y1 + 1 <= yApex && rowSpanOpen(isAuthored, u0, u1, y1 + 1)) y1 += 1;
  return { u0, u1, y0, y1, authored: true };
};

// Rasterize inclusive row intervals once. Only rows touched by panes need storage.
class GableOpenings {
  readonly #rows = new Map<number, Uint8Array>();
  readonly #rects: GableOpeningRect[] = [];
  readonly #gable: GableTriangle;
  constructor(g: GableTriangle) {
    this.#gable = g;
  }
  get exclusions(): readonly GableOpeningRect[] {
    return this.#rects;
  }
  has(u: number, y: number): boolean {
    const mask = this.#rows.get(y);
    return mask !== undefined && mask[u - this.#gable.rows[y - this.#gable.yBase]!.u0] === 1;
  }
  add(rect: GableOpeningRect, pad = 0) {
    const g = this.#gable;
    let overlaps = false;
    for (let y = Math.max(g.yBase, rect.y0); y <= Math.min(g.yApex, rect.y1); y++) {
      const row = g.rows[y - g.yBase]!;
      if (rect.u1 < row.u0 || rect.u0 > row.u1) continue;
      const mask = this.#rows.get(y) ?? new Uint8Array(row.u1 - row.u0 + 1);
      mask.fill(1, Math.max(0, rect.u0 - row.u0), rect.u1 - row.u0 + 1);
      this.#rows.set(y, mask);
      overlaps = true;
    }
    if (overlaps) this.#rects.push(pad ? { ...rect, u0: rect.u0 - pad, u1: rect.u1 + pad } : rect);
  }
  addFeature(u: number, y: number, shutters: boolean) {
    this.add({ u0: u, u1: u, y0: y, y1: y, authored: false }, shutters ? 1 : 0);
  }
}

const gableSpan = (g: GableTriangle) => {
  let lo = Infinity,
    hi = -Infinity;
  for (const row of g.rows) {
    lo = Math.min(lo, row.u0);
    hi = Math.max(hi, row.u1);
  }
  return { lo, hi };
};

const declaredOpenings = (t: TrimCtx, g: GableTriangle, result: GableOpenings) => {
  if (!t.ctx.grid.openings.length) return;
  const { lo, hi } = gableSpan(g);
  const axis = g.ax ? 0 : 2;
  const fixed = g.ax ? 2 : 0;
  const hits = new Map<number, GableOpeningRect>();
  for (let u = lo; u <= hi; u++) {
    const column = openingsAt(
      t.ctx.grid.openings,
      g.ax ? u : g.v,
      g.ax ? g.v : u,
      g.yBase,
      g.yApex,
    );
    for (const { wall, from, to, order } of column) {
      if (wall !== g.dir || from[fixed] !== g.v || hits.has(order)) continue;
      hits.set(order, { u0: from[axis], u1: to[axis], y0: from[1], y1: to[1], authored: true });
    }
  }
  for (const [, rect] of [...hits].sort(([a], [b]) => a - b)) result.add(rect);
};

function collectGableOpenings(
  t: TrimCtx,
  g: GableTriangle,
  isPane: (t: TrimCtx, x: number, y: number, z: number) => boolean,
) {
  const result = new GableOpenings(g);
  declaredOpenings(t, g, result);
  const available = (u: number, y: number) => {
    const row = g.rows[y - g.yBase]!;
    return (
      u >= row.u0 &&
      u <= row.u1 &&
      !result.has(u, y) &&
      isPane(t, g.ax ? u : g.v, y, g.ax ? g.v : u)
    );
  };
  for (const row of g.rows) {
    for (let u = row.u0; u <= row.u1; u++) {
      if (!available(u, row.y)) continue;
      const rect = scanAuthoredGableRect(u, row.u1, row.y, g.yApex, available);
      result.add(rect);
      u = rect.u1;
    }
  }
  return result;
}

const emitEaveRunDetail = (
  t: TrimCtx,
  dir: CardinalFacing,
  at: (u: number) => V3,
  u0: number,
  u1: number,
  prof: TrimProfile,
): number => {
  const c = prof.slots.crown;
  const span = (u1 - u0 + 1) * 16;
  const { depth, bottom, top } = EAVE_BOARDS[c.eaveStyle];
  const fascia: StripSpec = [depth, 0, span, bottom, top, c.eaveTile];
  if (c.eaveStyle === 'sleek_fascia') {
    return (
      emitTrimStrip(t, at(u0), dir, [1.2, 0, span, 1.5, bottom, c.bracketTile]) +
      emitTrimStrip(t, at(u0), dir, fascia)
    );
  }
  let sub = emitTrimStrip(t, at(u0), dir, fascia);
  if (c.eaveStyle === 'dentil_course') {
    for (let k = u0; k <= u1; k += 1) {
      sub +=
        emitTrimStrip(t, at(k), dir, [1.6, 2, 6, 0, bottom, c.bracketTile, DIR_BIT.up]) +
        emitTrimStrip(t, at(k), dir, [1.6, 10, 14, 0, bottom, c.bracketTile, DIR_BIT.up]);
    }
    return sub;
  }
  const step = c.eaveStyle === 'armored_eave' ? 3 : 2;
  const [dTail, uA, uB] = c.eaveStyle === 'armored_eave' ? [2.5, 5, 11] : [3.2, 6, 10];
  for (let k = u0; k <= u1; k += step) {
    sub += emitTrimStrip(t, at(k), dir, [dTail, uA, uB, 0, bottom, c.bracketTile, DIR_BIT.up]);
  }
  return sub;
};

const emitEaveRow = (
  t: TrimCtx,
  dir: CardinalFacing,
  ax: boolean,
  y: number,
  fixed: number,
  offsets: readonly number[],
): number => {
  const at = (u: number): V3 => [ax ? u : fixed, y, ax ? fixed : u];
  const [ox, oz] = OUTWARD[dir];
  const exposed = (u: number) => {
    const [x, , z] = at(u);
    return trimVox(t, x + ox, y, z + oz) <= 0 && trimVox(t, x + ox, y - 1, z + oz) <= 0;
  };
  let count = 0;
  for (let i = 0; i < offsets.length; i++) {
    const start = offsets[i]!;
    if (!exposed(start)) continue;
    let end = start;
    while (offsets[i + 1] === end + 1 && exposed(end + 1)) {
      i++;
      end++;
    }
    count += splitTrimRun(t, at, start, end, 'crown', (lo, hi, prof) =>
      emitEaveRunDetail(t, dir, at, lo, hi, prof),
    );
  }
  return count;
};

const emitBargeboardCell = (t: TrimCtx, x: number, y: number, z: number): number => {
  const v = trimVox(t, x, y, z);
  const cached = t.ctx.parsedStates[v]!;
  const occSkip =
    (trimVox(t, x, y - 1, z) > 0 ? DIR_BIT.down : 0) |
    (trimVox(t, x, y + 1, z) > 0 ? DIR_BIT.up : 0);
  const crown = resolveTrimProfileAt(t.ctx.grid, x, y, z, t.profile).slots.crown;
  const { depth, bottom, top } = EAVE_BOARDS[crown.eaveStyle];
  let count = 0;
  for (const perp of PERP_DIRS[OPPOSITE[cached.facing]]) {
    const [px, pz] = OUTWARD[perp];
    if (trimVox(t, x + px, y, z + pz) <= 0 && trimVox(t, x - px, y, z - pz) > 0) {
      count += emitTrimStrip(t, [x, y, z], perp, [
        depth,
        0,
        16,
        0,
        top - bottom,
        crown.eaveTile,
        occSkip,
      ]);
      if (trimVox(t, x, y - 1, z) <= 0) {
        count += emitTrimStrip(t, [x, y, z], perp, [2.8, 5.5, 10.5, 0, 2.6, crown.bracketTile]);
      }
    }
  }
  return count;
};

const emitRoofEavesAndBargeboards = (t: TrimCtx, stairs: RoofCandidates['stairs']): number => {
  let count = 0;
  for (const [y, layer] of stairs) {
    for (const dir of CARDINALS) {
      const rows = layer.rows.get(dir);
      if (!rows) continue;
      for (const [v, offsets] of orderedRows(rows))
        count += emitEaveRow(t, dir, OUTWARD[dir][1] !== 0, y, v, offsets);
    }
    for (const [x, , z] of layer.cells) count += emitBargeboardCell(t, x, y, z);
  }
  return count;
};

const emitChimneyCell = (t: TrimCtx, x: number, y: number, z: number): number => {
  const v = trimVox(t, x, y, z);
  const desc = t.ctx.descriptors[v]!;
  if (nativeVoxelAt(t.ctx.grid, x, y - 1, z) !== v || nativeVoxelAt(t.ctx.grid, x, y - 2, z) !== v)
    return 0;
  let openSides = 0;
  for (const c of CARDINALS)
    if (trimVox(t, x + OUTWARD[c][0], y, z + OUTWARD[c][1]) <= 0) openSides += 1;
  if (openSides < 3) return 0;
  const ab = trimVox(t, x, y + 1, z);
  const onSlab =
    nativeVoxelAt(t.ctx.grid, x, y + 1, z) > 0 &&
    t.ctx.descriptors[ab]!.shape === 'slab' &&
    trimVox(t, x, y + 2, z) <= 0;
  if (ab > 0 && !onSlab) return 0;
  const specs = chimneyCapSpecs(desc.top, t.profile.slots.details.pipeTile, onSlab);
  return emitTrimSpecs(t, [x, y + 1, z], specs, DIR_BIT.down, [x, onSlab ? y + 2 : y + 1, z]);
};

const emitChimneyCaps = (t: TrimCtx, bricks: RoofCandidates['bricks']): number => {
  let count = 0;
  for (const [x, y, z] of bricks) count += emitChimneyCell(t, x, y, z);
  return count;
};

interface RawGableRow extends GableRow {
  readonly hasOpening: boolean;
  readonly clearCount: number;
}

const isTrimOpeningCell = (t: TrimCtx, x: number, y: number, z: number): boolean => {
  const st = nativeVoxelAt(t.ctx.grid, x, y, z);
  if (st <= 0) return false;
  const desc = t.ctx.descriptors[st];
  if (!desc) return false;
  return (
    desc.shape === 'pane' ||
    desc.shape === 'door' ||
    desc.shape === 'trapdoor' ||
    desc.shape === 'fence' ||
    desc.material === 'glass'
  );
};

const isWallTileMasonry = (t: TrimCtx, x: number, y: number, z: number): boolean => {
  const st = nativeVoxelAt(t.ctx.grid, x, y, z);
  if (st <= 0) return false;
  return !!t.ctx.descriptors[st]?.masonry;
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
  span: Span,
  y: number,
): RawGableRow[] => {
  const [ox, oz] = OUTWARD[dir];
  const ov = ax ? oz : ox;
  const rows: RawGableRow[] = [];
  const isRunCell = (u: number): boolean => {
    const [x, z] = [ax ? u : v, ax ? v : u];
    return (
      hasClearGableFace(t, x, y, z, ox, oz) ||
      (trimVox(t, x + ox, y, z + oz) <= 0 && isTrimOpeningCell(t, x, y, z))
    );
  };
  emitRuns(span.min, span.max + 1, isRunCell, (u0, u1) => {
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

const scanSliceGables = (
  t: TrimCtx,
  dir: CardinalFacing,
  v: number,
  rows: readonly [number, Span][],
): readonly { readonly tri: GableTriangle; readonly hasOpening: boolean }[] => {
  const ax = dir === 'north' || dir === 'south';
  const rowsByY = new Map<number, RawGableRow[]>();
  for (const [y, span] of rows) {
    rowsByY.set(y, collectSliceGableRows(t, dir, ax, v, span, y));
  }
  return collectGableChains(rowsByY, t.ctx.maxY).map((chain) =>
    buildTriangleFromRows(t, dir, ax, v, chain),
  );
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
  const mTile = o.mullionTile;
  return (
    emitOutwardBox(
      t,
      pos,
      dir,
      [0, 0.85, 2.8, 13.2, 2.5, 13.5, o.paneTile, backSkip, o.paneLayer],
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
  if (!withShutters || !prof.timberFrame) return count;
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
    emitOutwardBox(
      t,
      pos,
      dir,
      [0, 0.75, 2.8, 13.2, 2.4, 13.6, prof.slots.details.ventGrilleTile, backSkip],
      smp,
    );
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
): {
  readonly row: GableRow;
  readonly uMid: number;
  readonly useWindow: boolean;
} | null => {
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

const recordCoverage = (g: GableTriangle, articulatedGables: Set<string>): void => {
  for (const row of g.rows) {
    for (let u = row.u0; u <= row.u1; u++) {
      articulatedGables.add(gableCellKey(g.dir, g.v, row.y, u));
    }
  }
};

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
  const openings = collectGableOpenings(t, g, isTrimOpeningCell);
  const feature = hasOpening || openings.exclusions.length ? null : pickGableFeatureCell(t, g);
  if (feature)
    openings.addFeature(feature.uMid, feature.row.y, feature.useWindow && prof.timberFrame);
  let count = emitGableTrussFraming(t, g, prof, openings);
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
  if (count > 0 && articulatedGables) recordCoverage(g, articulatedGables);
  return count;
};

/**
 * Emit king-post/collar-tie/diagonal truss framing plus centered attic windows or louver vents
 * across every pitched roof gable triangle on all exterior elevations.
 */
const emitGableWindows = (
  t: TrimCtx,
  slopes: RoofCandidates['slopes'],
  articulatedGables?: Set<string>,
): number => {
  let count = 0;
  for (const dir of CARDINALS) {
    const slices = slopes.get(dir);
    if (!slices) continue;
    for (const [v, rows] of orderedRows(slices)) {
      const eligible = orderedRows(rows).filter(([, span]) => span.max - span.min >= 2);
      if (eligible.length < 2) continue;
      for (const item of scanSliceGables(t, dir, v, eligible)) {
        count += emitSingleGable(t, item.tri, item.hasOpening, articulatedGables);
      }
    }
  }
  return count;
};

const hasClearGableFace = (
  t: TrimCtx,
  x: number,
  y: number,
  z: number,
  ox: number,
  oz: number,
): boolean =>
  trimSolid(t, x, y, z) &&
  trimVox(t, x + ox, y, z + oz) <= 0 &&
  !isInteriorRoomAirCell(t.ctx.grid, x + ox, y, z + oz);

const isWallFramingCell = (t: TrimCtx, x: number, y: number, z: number): boolean => {
  const v = nativeVoxelAt(t.ctx.grid, x, y, z);
  return v > 0 && Boolean(t.ctx.descriptors[v]?.framing);
};

const resolveGableTrussTiles = (
  prof: TrimProfile,
  masonryWall: boolean,
): {
  readonly beamTile: string;
  readonly postTile: string;
  readonly collarTile: string;
} => {
  if (!prof.timberFrame) {
    return {
      beamTile: prof.slots.frame.beltTile,
      postTile: prof.slots.frame.primaryTile,
      collarTile: prof.slots.opening.headerTile,
    };
  }
  if (masonryWall) {
    const stone = prof.slots.opening.keystoneTile;
    return { beamTile: stone, postTile: stone, collarTile: prof.archTile };
  }
  return {
    beamTile: prof.slots.frame.beltTile,
    postTile: prof.slots.frame.primaryTile,
    collarTile: prof.slots.crown.eaveTile,
  };
};

const emitTrussBox = (
  t: TrimCtx,
  ax: boolean,
  fixed: number,
  u: number,
  y: number,
  dir: CardinalFacing,
  d1: number,
  u0: number,
  u1: number,
  y0: number,
  y1: number,
  tile: string,
): number => {
  if (y1 <= y0) return 0;
  const [ox, oz] = OUTWARD[dir];
  const pos: V3 = [ax ? u : fixed, y, ax ? fixed : u];
  const smp: V3 = [pos[0] + ox, y, pos[2] + oz];
  if (!hasClearGableFace(t, pos[0], y, pos[2], ox, oz)) return 0;
  return emitOutwardBox(t, pos, dir, [0, d1, u0, u1, y0, y1, tile, DIR_BIT[OPPOSITE[dir]]], smp);
};

const emitRowBeam = (
  t: TrimCtx,
  g: GableTriangle,
  row: GableRow,
  y0: number,
  y1: number,
  tile: string,
  skipIfFraming: boolean,
  openings: GableOpenings,
): number => {
  let count = 0;
  for (let u = row.u0; u <= row.u1; u += 1) {
    if (openings.has(u, row.y)) continue;
    const x = g.ax ? u : g.v;
    const z = g.ax ? g.v : u;
    if (skipIfFraming && isWallFramingCell(t, x, row.y, z)) continue;
    count += emitTrussBox(t, g.ax, g.v, u, row.y, g.dir, 1.45, 0, 16, y0, y1, tile);
  }
  return count;
};

const emitRowKingPost = (
  t: TrimCtx,
  g: GableTriangle,
  row: GableRow,
  uMid: number,
  even: boolean,
  postTile: string,
  openings: GableOpenings,
): number => {
  let count = 0;
  if (even) {
    if (uMid >= row.u0 && uMid <= row.u1 && !openings.has(uMid, row.y)) {
      count += emitTrussBox(t, g.ax, g.v, uMid, row.y, g.dir, 1.55, 13.6, 16, 0, 16, postTile);
    }
    if (uMid + 1 >= row.u0 && uMid + 1 <= row.u1 && !openings.has(uMid + 1, row.y)) {
      count += emitTrussBox(t, g.ax, g.v, uMid + 1, row.y, g.dir, 1.55, 0, 2.4, 0, 16, postTile);
    }
    return count;
  }
  if (uMid >= row.u0 && uMid <= row.u1 && !openings.has(uMid, row.y)) {
    count += emitTrussBox(t, g.ax, g.v, uMid, row.y, g.dir, 1.55, 6.2, 9.8, 0, 16, postTile);
  }
  return count;
};

const emitQueenPostCol = (
  t: TrimCtx,
  g: GableTriangle,
  q: number,
  collarRow: GableRow | undefined,
  postTile: string,
  openings: GableOpenings,
): number => {
  const maxCollarY = collarRow ? collarRow.y : g.yApex;
  const rowsInCol = g.rows.filter((r) => r.y <= maxCollarY && q >= r.u0 && q <= r.u1);
  if (rowsInCol.length === 0) return 0;
  const topY = rowsInCol[rowsInCol.length - 1]!.y;
  let count = 0;
  for (const row of rowsInCol) {
    if (openings.has(q, row.y)) continue;
    const y0 = row.y === g.yBase ? 3.2 : 0;
    const y1 = collarRow && row.y === collarRow.y && topY === collarRow.y ? 12.2 : 16;
    count += emitTrussBox(t, g.ax, g.v, q, row.y, g.dir, 1.35, 6.5, 9.5, y0, y1, postTile);
  }
  return count;
};

const emitKingAndQueenPosts = (
  t: TrimCtx,
  g: GableTriangle,
  collarRow: GableRow | undefined,
  postTile: string,
  openings: GableOpenings,
): number => {
  const span = g.uBase1 - g.uBase0 + 1;
  const uMid = Math.floor((g.uBase0 + g.uBase1) / 2);
  const even = span % 2 === 0;
  let count = 0;
  for (const row of g.rows) {
    count += emitRowKingPost(t, g, row, uMid, even, postTile, openings);
  }
  if (span >= 7) {
    const [qL, qR] = [g.uBase0 + 1, g.uBase1 - 1];
    count += emitQueenPostCol(t, g, qL, collarRow, postTile, openings);
    if (qR !== qL) count += emitQueenPostCol(t, g, qR, collarRow, postTile, openings);
  }
  return count;
};

const emitGableJambAt = (
  t: TrimCtx,
  g: GableTriangle,
  u: number,
  y: number,
  u0: number,
  u1: number,
  tile: string,
): number => {
  const x = g.ax ? u : g.v;
  const z = g.ax ? g.v : u;
  if (isWallFramingCell(t, x, y, z)) return 0;
  return emitTrussBox(t, g.ax, g.v, u, y, g.dir, 1.5, u0, u1, 0, 16, tile);
};

const emitOpeningLintel = (
  t: TrimCtx,
  g: GableTriangle,
  op: GableOpeningRect,
  beamTile: string,
) => {
  let count = 0;
  const lintelRow = g.rows[op.y1 + 1 - g.yBase];
  if (!lintelRow) return count;
  const l0 = Math.max(lintelRow.u0, op.u0);
  const l1 = Math.min(lintelRow.u1, op.u1);
  for (let u = l0; u <= l1; u += 1) {
    if (!isWallFramingCell(t, g.ax ? u : g.v, lintelRow.y, g.ax ? g.v : u)) {
      count += emitTrussBox(t, g.ax, g.v, u, lintelRow.y, g.dir, 1.5, 0, 16, 0, 3.2, beamTile);
    }
  }
  return count;
};

const emitSingleGableOpeningFrame = (
  t: TrimCtx,
  g: GableTriangle,
  op: GableOpeningRect,
  beamTile: string,
  postTile: string,
): number => {
  let count = 0;
  for (let y = Math.max(op.y0, g.yBase); y <= Math.min(op.y1, g.yApex); y += 1) {
    const row = g.rows[y - g.yBase]!;
    if (op.u0 > row.u1 || op.u1 < row.u0) continue;
    if (op.u0 - 1 >= row.u0) count += emitGableJambAt(t, g, op.u0 - 1, y, 12.4, 16, postTile);
    if (op.u1 + 1 <= row.u1) count += emitGableJambAt(t, g, op.u1 + 1, y, 0, 3.6, postTile);
  }
  return count + emitOpeningLintel(t, g, op, beamTile);
};

const emitGableOpeningFrames = (
  t: TrimCtx,
  g: GableTriangle,
  beamTile: string,
  postTile: string,
  openings: GableOpenings,
): number => {
  let count = 0;
  for (const op of openings.exclusions) {
    if (op.authored) count += emitSingleGableOpeningFrame(t, g, op, beamTile, postTile);
  }
  return count;
};

const STRUT_HALF_WIDTH = 1.4 / 16;

// Clip the segment to a horizontal strip, then project its full extent onto U.
const strutSpan = (
  uA: number,
  yA: number,
  uB: number,
  yB: number,
  lo: number,
  hi: number,
): readonly [number, number] => {
  const slope = (uB - uA) / (yB - yA);
  const a = uA + (Math.max(yA, lo) - yA) * slope;
  const b = uA + (Math.min(yB, hi) - yA) * slope;
  return [Math.min(a, b), Math.max(a, b)];
};

const avoidsPanes = (
  uA: number,
  yA: number,
  uB: number,
  yB: number,
  exclusions: readonly GableOpeningRect[],
) => {
  const pad = 0.15;
  for (const ex of exclusions) {
    const lo = ex.y0 - pad,
      hi = ex.y1 + 1 + pad;
    if (hi < yA || lo > yB) continue;
    const [left, right] = strutSpan(uA, yA, uB, yB, lo, hi);
    if (left <= ex.u1 + 1 + pad && right >= ex.u0 - pad) return false;
  }
  return true;
};

const clearStrutRow = (
  t: TrimCtx,
  g: GableTriangle,
  y: number,
  left: number,
  right: number,
  start: number | undefined,
  end: number | undefined,
) => {
  const [ox, oz] = OUTWARD[g.dir];
  for (let u = Math.floor(left); u <= Math.floor(right); u++) {
    const x = g.ax ? u : g.v,
      z = g.ax ? g.v : u;
    if (!hasClearGableFace(t, x, y, z, ox, oz)) return false;
    if (u !== start && u !== end && isWallFramingCell(t, x, y, z)) return false;
  }
  return true;
};

const isStrutPathClear = (
  t: TrimCtx,
  g: GableTriangle,
  uA: number,
  yA: number,
  uB: number,
  yB: number,
  exclusions: readonly GableOpeningRect[],
): boolean => {
  if (!avoidsPanes(uA, yA, uB, yB, exclusions)) return false;
  for (let y = Math.floor(yA); y <= Math.floor(yB); y++) {
    const [left, right] = strutSpan(uA, yA, uB, yB, y - STRUT_HALF_WIDTH, y + 1 + STRUT_HALF_WIDTH);
    const start = y === Math.floor(yA) ? Math.floor(uA) : undefined;
    const end = y === Math.floor(yB) ? Math.floor(uB) : undefined;
    if (!clearStrutRow(t, g, y, left - STRUT_HALF_WIDTH, right + STRUT_HALF_WIDTH, start, end))
      return false;
  }
  return true;
};

const emitOrientedStrut = (
  t: TrimCtx,
  g: GableTriangle,
  uA: number,
  yA: number,
  uB: number,
  yB: number,
  tile: string,
): number => {
  const { grid } = t.ctx;
  const [w, _h, d] = grid.size;
  const [hw, hd] = [w / 2, d / 2];
  const [ox, oz] = OUTWARD[g.dir];
  const wallPlane = g.v + ((g.ax ? oz : ox) > 0 ? 1 : 0);
  const toWorld = (u: number, y: number): Vec3 =>
    g.ax ? [u - hw, y, wallPlane - hd] : [wallPlane - hw, y, u - hd];
  const quads = buildOrientedPrismQuads(
    toWorld(uA, yA),
    toWorld(uB, yB),
    [ox, 0, oz],
    STRUT_HALF_WIDTH,
    1.3 / 16,
  );
  if (quads.length === 0) return 0;
  const midU = Math.floor((uA + uB) * 0.5);
  const midY = Math.floor((yA + yB) * 0.5);
  const smpX = (g.ax ? midU : g.v) + ox;
  const smpZ = (g.ax ? g.v : midU) + oz;
  return t.emitStrut(tile, quads, [smpX, midY, smpZ], g.dir);
};

const tryEmitBayStrut = (
  t: TrimCtx,
  g: GableTriangle,
  uA: number,
  yA: number,
  uB: number,
  yB: number,
  exclusions: readonly GableOpeningRect[],
  tile: string,
): number =>
  isStrutPathClear(t, g, uA, yA, uB, yB, exclusions)
    ? emitOrientedStrut(t, g, uA, yA, uB, yB, tile)
    : 0;

const emitAngledGableStruts = (
  t: TrimCtx,
  g: GableTriangle,
  collarRow: GableRow | undefined,
  postTile: string,
  exclusions: readonly GableOpeningRect[],
): number => {
  const span = g.uBase1 - g.uBase0 + 1;
  if (g.masonryWall || span < 5 || g.rows.length < 2) return 0;
  const targetRow = collarRow ?? g.rows[g.rows.length - 1]!;
  const baseY = g.yBase + 1.6 / 16;
  const collarY = targetRow.y + (collarRow ? 13.8 : 12.6) / 16;
  const uCenter = (g.uBase0 + g.uBase1 + 1) * 0.5;
  const uFootL = span >= 7 ? g.uBase0 + 1.5 : g.uBase0 + 1.2;
  const uFootR = span >= 7 ? g.uBase1 - 0.5 : g.uBase1 - 0.2;
  let count = 0;
  const leftPrimary = tryEmitBayStrut(t, g, uFootL, baseY, uCenter, collarY, exclusions, postTile);
  if (leftPrimary > 0) {
    count += leftPrimary;
  } else if (exclusions.length > 0) {
    const minExU0 = exclusions.reduce((m, e) => Math.min(m, e.u0), Infinity);
    if (minExU0 - uFootL >= 1.2) {
      count += tryEmitBayStrut(t, g, uFootL, baseY, minExU0 - 0.25, collarY, exclusions, postTile);
    }
  }
  const rightPrimary = tryEmitBayStrut(t, g, uFootR, baseY, uCenter, collarY, exclusions, postTile);
  if (rightPrimary > 0) {
    count += rightPrimary;
  } else if (exclusions.length > 0) {
    const maxExU1 = exclusions.reduce((m, e) => Math.max(m, e.u1), -Infinity);
    if (uFootR - (maxExU1 + 1) >= 1.2) {
      count += tryEmitBayStrut(t, g, uFootR, baseY, maxExU1 + 1.25, collarY, exclusions, postTile);
    }
  }
  return count;
};

const emitApexBargeboardCollar = (
  t: TrimCtx,
  g: GableTriangle,
  postTile: string,
  collarTile: string,
  openings: GableOpenings,
): number => {
  const apex = g.rows[g.rows.length - 1]!;
  let count = 0;
  for (let u = apex.u0; u <= apex.u1; u += 1) {
    if (openings.has(u, apex.y)) continue;
    count += emitTrussBox(t, g.ax, g.v, u, apex.y, g.dir, 1.75, 1.2, 14.8, 10.5, 14.8, collarTile);
    if (u === Math.floor((apex.u0 + apex.u1) / 2)) {
      count += emitTrussBox(t, g.ax, g.v, u, apex.y, g.dir, 1.85, 6.2, 9.8, 1.5, 15.5, postTile);
    }
  }
  return count;
};

/** Emit opening-solved king/queen posts, collar tie, and continuous angled 3D timber struts across a gable. */
const emitGableTrussFraming = (
  t: TrimCtx,
  g: GableTriangle,
  prof: TrimProfile,
  openings: GableOpenings,
): number => {
  const { beamTile, postTile, collarTile } = resolveGableTrussTiles(prof, g.masonryWall);
  const baseRow = g.rows[0]!;
  const collarRow =
    g.rows.length >= 3 ? g.rows[Math.max(1, Math.floor(g.rows.length * 0.55))] : undefined;
  let count = emitRowBeam(t, g, baseRow, 0, 3.2, beamTile, true, openings);
  if (collarRow) {
    count += emitRowBeam(t, g, collarRow, 12.2, 15.4, beamTile, false, openings);
  }
  count += emitGableOpeningFrames(t, g, beamTile, postTile, openings);
  count += emitKingAndQueenPosts(t, g, collarRow, postTile, openings);
  count += emitAngledGableStruts(t, g, collarRow, postTile, openings.exclusions);
  count += emitApexBargeboardCollar(t, g, postTile, collarTile, openings);
  return count;
};

const ridgeTop = (t: TrimCtx, x: number, y: number, z: number) => {
  const v = nativeVoxelAt(t.ctx.grid, x, y, z);
  if (v <= 0 || trimVox(t, x, y + 1, z) > 0) return null;
  const shape = t.ctx.descriptors[v]!.shape;
  if (shape === 'full') return y + 1;
  if (shape !== 'slab') return null;
  const box = slabBoxSpec(t.ctx.parsedStates[v]!.parsed.properties);
  return box.from[1] === 0 ? y + box.to[1] / 16 : null;
};

const emitRidgeFinial = (
  t: TrimCtx,
  pos: V3,
  smp: V3,
  axisX: boolean,
  atStart: boolean,
  baseY: number,
  prof: TrimProfile,
): number => {
  const [a0, a1] = atStart ? [1, 5] : [11, 15];
  const spec: LocalBoxSpec = {
    from: [axisX ? a0 : 6, baseY, axisX ? 6 : a0],
    to: [axisX ? a1 : 10, baseY + 4.2, axisX ? 10 : a1],
    layer: prof.accentLayer,
    tileOverride: prof.slots.crown.finialTile,
  };
  return emitTrimBox(t, pos, smp, spec, DIR_BIT.down);
};

const emitRidgeFinials = (
  t: TrimCtx,
  p0: V3,
  p1: V3,
  y: number,
  emitY: number,
  yBase: number,
  axisX: boolean,
  hasEnd: boolean,
  prof: TrimProfile,
): number => {
  const [dx, dz] = [axisX ? 1 : 0, axisX ? 0 : 1];
  let count = 0;
  if (trimVox(t, p0[0] - dx, y, p0[2] - dz) <= 0) {
    count += emitRidgeFinial(
      t,
      [p0[0], emitY, p0[2]],
      [p0[0], emitY, p0[2]],
      axisX,
      true,
      yBase + 3.2,
      prof,
    );
  }
  if (hasEnd && trimVox(t, p1[0] + dx, y, p1[2] + dz) <= 0) {
    count += emitRidgeFinial(
      t,
      [p1[0], emitY, p1[2]],
      [p1[0], emitY, p1[2]],
      axisX,
      false,
      yBase + 3.2,
      prof,
    );
  }
  return count;
};

const emitRidgeRun = (
  t: TrimCtx,
  axisX: boolean,
  y: number,
  fixed: number,
  u0: number,
  u1: number,
  top: number,
  hasEnd: boolean,
): number => {
  const at = (u: number): V3 => [axisX ? u : fixed, y, axisX ? fixed : u];
  const [p0, p1] = [at(u0), at(u1)];
  if (top >= t.ctx.maxY) return 0;
  const emitY = Math.floor(top);
  const yBase = (top - emitY) * 16;
  const mid = at(Math.floor((u0 + u1) / 2));
  const prof = resolveTrimProfileAt(t.ctx.grid, mid[0], y, mid[2], t.profile);
  const span = (u1 - u0 + 1) * 16;
  const beamSpec: LocalBoxSpec = {
    from: [axisX ? 0 : 4.5, yBase, axisX ? 4.5 : 0],
    to: [axisX ? span : 11.5, yBase + 3.2, axisX ? 11.5 : span],
    layer: 'opaque',
    tileOverride: prof.slots.crown.ridgeBeamTile,
  };
  return (
    emitTrimBox(t, [p0[0], emitY, p0[2]], [mid[0], emitY, mid[2]], beamSpec, DIR_BIT.down) +
    emitRidgeFinials(t, p0, p1, y, emitY, yBase, axisX, hasEnd, prof)
  );
};

type Stairs = RoofCandidates['stairs'];

// The stair index uses outward directions. Either flank can be one level lower.
function flanks(stairs: Stairs, y: number, dir: CardinalFacing, offset: number) {
  const rows = new Map<number, Set<number>>();
  for (const level of [y - 1, y]) {
    for (const [fixed, cells] of stairs.get(level)?.rows.get(dir) ?? []) {
      const v = fixed + offset;
      const row = rows.get(v) ?? new Set<number>();
      for (const u of cells) row.add(u);
      rows.set(v, row);
    }
  }
  return rows;
}

function ridgeCells(
  t: TrimCtx,
  y: number,
  axisX: boolean,
  v: number,
  row: Set<number>,
  opposite: Set<number>,
  seen: Set<number>,
) {
  const cells: { u: number; top: number }[] = [];
  for (const u of row) {
    if (!opposite.has(u)) continue;
    const x = axisX ? u : v,
      z = axisX ? v : u;
    const key = packVoxelKey(x, y, z);
    if (seen.has(key)) continue;
    const top = ridgeTop(t, x, y, z);
    if (top === null) continue;
    seen.add(key);
    cells.push({ u, top });
  }
  return cells.sort((a, b) => a.u - b.u);
}

function emitRidgeRow(
  t: TrimCtx,
  y: number,
  axisX: boolean,
  v: number,
  row: Set<number>,
  opposite: Set<number>,
  seen: Set<number>,
) {
  let count = 0;
  const cells = ridgeCells(t, y, axisX, v, row, opposite, seen);
  for (let i = 0; i < cells.length; i++) {
    const { u: start, top } = cells[i]!;
    const hasPrevious = cells[i - 1]?.u === start - 1;
    while (cells[i + 1]?.u === cells[i]!.u + 1 && cells[i + 1]!.top === top) i++;
    const end = cells[i]!.u;
    const hasEnd = cells[i + 1]?.u !== end + 1 && (hasPrevious || end > start);
    count += emitRidgeRun(t, axisX, y, v, start, end, top, hasEnd);
  }
  return count;
}

function emitRidgeAxisAtY(
  t: TrimCtx,
  y: number,
  axisX: boolean,
  stairs: Stairs,
  seen: Set<number>,
) {
  const low = flanks(stairs, y, axisX ? 'north' : 'west', 1);
  if (!low.size) return 0;
  const high = flanks(stairs, y, axisX ? 'south' : 'east', -1);
  let count = 0;
  for (const [v, row] of orderedRows(low)) {
    const opposite = high.get(v);
    if (!opposite) continue;
    count += emitRidgeRow(t, y, axisX, v, row, opposite, seen);
  }
  return count;
}

function emitRidgeCrests(t: TrimCtx, stairs: Stairs) {
  const levels = new Set<number>();
  for (const y of stairs.keys()) {
    levels.add(y);
    levels.add(y + 1);
  }
  const seen = new Set<number>();
  let count = 0;
  for (const y of [...levels].sort((a, b) => a - b)) {
    if (y < 2 || y >= t.ctx.maxY) continue;
    count += emitRidgeAxisAtY(t, y, true, stairs, seen);
    count += emitRidgeAxisAtY(t, y, false, stairs, seen);
  }
  return count;
}

const isParapetCandidate = (t: TrimCtx, x: number, y: number, z: number): TrimProfile | null => {
  if (y < 1 || y + 1 >= t.ctx.maxY) return null;
  if (!trimSolid(t, x, y, z) || trimVox(t, x, y + 1, z) > 0 || !trimSolid(t, x, y - 1, z))
    return null;
  const desc = t.ctx.descriptors[trimVox(t, x, y, z)]!;
  if (desc.chimney) return null;
  for (const dir of CARDINALS) {
    const nv = nativeVoxelAt(t.ctx.grid, x + OUTWARD[dir][0], y, z + OUTWARD[dir][1]);
    if (nv > 0 && t.ctx.descriptors[nv]!.shape === 'stair') return null;
  }
  const prof = resolveTrimProfileAt(t.ctx.grid, x, y, z, t.profile);
  return prof.slots.crown.parapetStyle === 'none' ? null : prof;
};

const exposedMask = (t: TrimCtx, x: number, y: number, z: number): number => {
  let mask = 0;
  for (const dir of CARDINALS) {
    const [ox, oz] = OUTWARD[dir];
    if (
      trimVox(t, x + ox, y, z + oz) <= 0 &&
      !isInteriorRoomAirCell(t.ctx.grid, x + ox, y, z + oz)
    ) {
      mask |= DIR_BIT[dir];
    }
  }
  return mask;
};

const cornerAxisSpan = (neg: boolean, pos: boolean): readonly [number, number] =>
  neg ? [-1.5, 5.5] : pos ? [10.5, 17.5] : [5, 11];

const emitParapetCornerAccent = (t: TrimCtx, pos: V3, exp: number, prof: TrimProfile): number => {
  const n = (exp & DIR_BIT.north) !== 0;
  const s = (exp & DIR_BIT.south) !== 0;
  const e = (exp & DIR_BIT.east) !== 0;
  const w = (exp & DIR_BIT.west) !== 0;
  if (!(w || e) || !(n || s)) return 0;
  const [x0, x1] = cornerAxisSpan(w, e);
  const [z0, z1] = cornerAxisSpan(n, s);
  const cornerSpec: LocalBoxSpec = {
    from: [x0, 2.2, z0],
    to: [x1, 4.4, z1],
    layer: prof.accentLayer,
    tileOverride: prof.slots.crown.copingAccentTile,
  };
  return emitTrimBox(t, pos, pos, cornerSpec, DIR_BIT.down);
};

const emitParapetCell = (
  t: TrimCtx,
  x: number,
  y: number,
  z: number,
  prof: TrimProfile,
  columns: ReadonlyMap<number, number>,
): number => {
  const exp = exposedMask(t, x, y, z);
  if (exp === 0) return 0;
  const crown = prof.slots.crown;
  const pos: V3 = [x, y + 1, z];
  const capSpec: LocalBoxSpec = {
    from: [(exp & DIR_BIT.west) !== 0 ? -1.2 : 0, 0, (exp & DIR_BIT.north) !== 0 ? -1.2 : 0],
    to: [(exp & DIR_BIT.east) !== 0 ? 17.2 : 16, 2.2, (exp & DIR_BIT.south) !== 0 ? 17.2 : 16],
    layer: 'opaque',
    tileOverride: crown.copingTile,
  };
  let skip = DIR_BIT.down;
  for (const dir of CARDINALS) {
    if ((exp & DIR_BIT[dir]) !== 0) continue;
    const [ox, oz] = OUTWARD[dir];
    if (y < (columns.get((z + oz) * t.ctx.grid.size[0] + x + ox) ?? Infinity)) continue;
    if (isParapetCandidate(t, x + ox, y, z + oz) && exposedMask(t, x + ox, y, z + oz) !== 0) {
      skip |= DIR_BIT[dir];
    }
  }
  return emitTrimBox(t, pos, pos, capSpec, skip) + emitParapetCornerAccent(t, pos, exp, prof);
};

function parapetColumns(t: TrimCtx) {
  const [w, , d] = t.ctx.grid.size;
  const columns = new Map<number, number>();

  for (const room of t.ctx.grid.rooms) {
    if (!room.enclosed || room.to[1] >= t.ctx.maxY - 1) continue;
    for (let z = Math.max(0, room.from[2] - 1); z <= Math.min(d - 1, room.to[2] + 1); z++) {
      for (let x = Math.max(0, room.from[0] - 1); x <= Math.min(w - 1, room.to[0] + 1); x++) {
        const key = z * w + x;
        columns.set(key, Math.min(columns.get(key) ?? Infinity, room.to[1]));
      }
    }
  }
  return columns;
}

function emitParapetCopings(t: TrimCtx) {
  const [w] = t.ctx.grid.size;
  const columns = parapetColumns(t);
  if (!columns.size) return 0;
  const starts = new Map<number, number[]>();
  let count = 0;
  for (const [cell, y] of columns) {
    const start = Math.max(2, y);
    const list = starts.get(start) ?? [];
    list.push(cell);
    starts.set(start, list);
  }
  const cells: number[] = [];
  for (let y = 2; y < t.ctx.maxY - 1; y++) {
    const added = starts.get(y);
    if (added) {
      for (const cell of added) cells.push(cell);
      cells.sort((a, b) => a - b);
    }
    for (const cell of cells) {
      const x = cell % w,
        z = Math.floor(cell / w);
      const prof = isParapetCandidate(t, x, y, z);
      if (prof) count += emitParapetCell(t, x, y, z, prof, columns);
    }
  }
  return count;
}

const emitRoofCrowns = (t: TrimCtx, stairs: Stairs) =>
  emitRidgeCrests(t, stairs) + emitParapetCopings(t);

export const emitArchitecturalTrims = (
  ctx: MeshCtx,
  scratch: NonFullScratch,
  profile: TrimProfile = resolveStructureTrimProfile(ctx.grid),
  articulatedGables?: Set<string>,
): number => {
  return emitTrimBoxes(
    ctx,
    (pos, sample, spec, tile, skip) =>
      emitStructureTrimBox(ctx, scratch, pos, sample, spec, tile, skip),
    structureStrutEmitter(ctx, scratch),
    profile,
    articulatedGables,
  );
};

/** Visits the same architectural boxes before target-specific tessellation. */
export const emitTrimBoxes = (
  ctx: TrimCtx['ctx'],
  emitBox: TrimBoxEmitter,
  emitStrut: TrimStrutEmitter,
  profile: TrimProfile = resolveStructureTrimProfile(ctx.grid),
  articulatedGables?: Set<string>,
): number => {
  const t: TrimCtx = { ctx, emitBox, emitStrut, profile };
  const roof = indexTrimCandidates(ctx);
  const beltLevels = collectBeltCourseLevels(ctx.grid);
  const beltSet = new Set<number>(beltLevels);
  return (
    emitPlinthCourses(t, roof.plinth) +
    emitCornerPilasters(t, beltSet) +
    emitCornerQuoins(t) +
    emitTimberBayFraming(t) +
    emitFloorBeltCourses(t, beltLevels) +
    emitJettyCorbels(t) +
    emitWindowAndDoorTrims(t) +
    emitGableWindows(t, roof.slopes, articulatedGables) +
    emitEntryCanopies(t) +
    emitRoofEavesAndBargeboards(t, roof.stairs) +
    emitRoofCrowns(t, roof.stairs) +
    emitChimneyCaps(t, roof.bricks) +
    emitFacadeAccents(t)
  );
};

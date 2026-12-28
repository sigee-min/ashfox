import { readCell } from '../bricks';
import {
  hasClearGableFace,
  isWallFramingCell,
  collectGableOpenings,
  emitGableLouverVent,
  emitGableWindowAssembly,
  isTrimOpeningCell,
  pickGableFeatureCell,
  recordCoverage,
  scanSliceGables,
  GableOpenings,
  type GableRow,
  type GableOpeningRect,
  type GableTriangle,
} from './gable';
import {
  orderedRows,
  resolveTrimProfileAt,
  type RoofCandidates,
  type V3,
  indexTrimCandidates,
  resolveStructureTrimProfile,
  type TrimBoxEmitter,
  type TrimCtx,
  type TrimStrutEmitter,
} from './context';
import { CARDINALS, OPPOSITE, OUTWARD } from '../spatial';
import { buildOrientedPrismQuads } from '../mesh/shapes';
import { BatchStore, type MeshCtx, type NonFullScratch } from '../mesh/batch';
import { appendPackedBatch, readableMeshBatch, type ReadableMeshBatch } from '../mesh/atlasDemote';
import type { StructureGrid } from '../contract';
import { sampleSkyVisibility } from '../mesh/lighting';
import type { Vec3 } from '../../../model/identity';
import { collectBeltCourseLevels } from '../mesh/subvoxel';
import { DIR_BIT, emitOutwardBox, emitStructureTrimBox, structureStrutEmitter } from './emit';
import { emitChimneyCaps, emitRoofCrowns, emitRoofEavesAndBargeboards } from './eaves';
import { emitTimberBayFraming } from './framing';
import { emitWindowAndDoorTrims } from './openings';
import { emitCornerPilasters, emitFloorBeltCourses, emitJettyCorbels } from './pilasters';
import { emitCornerQuoins, emitFacadeAccents, emitPlinthCourses } from './plinthAccents';
import type { TrimProfile } from './profile';
import { emitEntryCanopies } from './winSills';

export { resolveStructureTrimProfile };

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
  g: GableTriangle,
  u: number,
  y: number,
  d1: number,
  u0: number,
  u1: number,
  y0: number,
  y1: number,
  tile: string,
): number => {
  if (y1 <= y0) return 0;
  const [ox, oz] = OUTWARD[g.dir];
  const pos: V3 = [g.ax ? u : g.v, y, g.ax ? g.v : u];
  if (!hasClearGableFace(t, pos[0], y, pos[2], ox, oz)) return 0;
  return emitOutwardBox(
    t,
    pos,
    g.dir,
    [0, d1, u0, u1, y0, y1, tile, DIR_BIT[OPPOSITE[g.dir]]],
    [pos[0] + ox, y, pos[2] + oz],
  );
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
    if (skipIfFraming && isWallFramingCell(t, g.ax ? u : g.v, row.y, g.ax ? g.v : u)) continue;
    count += emitTrussBox(t, g, u, row.y, 1.45, 0, 16, y0, y1, tile);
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
  const parts: readonly (readonly [number, number, number])[] = even
    ? [
        [uMid, 13.6, 16],
        [uMid + 1, 0, 2.4],
      ]
    : [[uMid, 6.2, 9.8]];
  let count = 0;
  for (const [u, a, b] of parts) {
    if (u >= row.u0 && u <= row.u1 && !openings.has(u, row.y)) {
      count += emitTrussBox(t, g, u, row.y, 1.55, a, b, 0, 16, postTile);
    }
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
    count += emitTrussBox(t, g, q, row.y, 1.35, 6.5, 9.5, y0, y1, postTile);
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
): number =>
  isWallFramingCell(t, g.ax ? u : g.v, y, g.ax ? g.v : u)
    ? 0
    : emitTrussBox(t, g, u, y, 1.5, u0, u1, 0, 16, tile);

const emitOpeningLintel = (
  t: TrimCtx,
  g: GableTriangle,
  op: GableOpeningRect,
  beamTile: string,
) => {
  let count = 0;
  const lintelRow = g.rows[op.y1 + 1 - g.yBase];
  if (!lintelRow) return count;
  for (let u = Math.max(lintelRow.u0, op.u0); u <= Math.min(lintelRow.u1, op.u1); u += 1) {
    if (!isWallFramingCell(t, g.ax ? u : g.v, lintelRow.y, g.ax ? g.v : u)) {
      count += emitTrussBox(t, g, u, lintelRow.y, 1.5, 0, 16, 0, 3.2, beamTile);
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
  const support = (u: number, y: number): V3 =>
    g.ax ? [Math.floor(u), Math.floor(y), g.v] : [g.v, Math.floor(y), Math.floor(u)];
  return t.emitStrut(tile, quads, [smpX, midY, smpZ], g.dir, [support(uA, yA), support(uB, yB)]);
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
    count += emitTrussBox(t, g, u, apex.y, 1.75, 1.2, 14.8, 10.5, 14.8, collarTile);
    if (u === Math.floor((apex.u0 + apex.u1) / 2)) {
      count += emitTrussBox(t, g, u, apex.y, 1.85, 6.2, 9.8, 1.5, 15.5, postTile);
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

// Candidate runs can cross a whole elevation. Revisit the run selection, but
// share tessellation for boxes with the same shape, sky and corner AO inputs.
interface TrimBox {
  readonly mesh: ReadableMeshBatch;
  readonly sky: number;
}
const trimBoxes = new WeakMap<StructureGrid, Map<string, TrimBox>>();

function sameNeighbors(grid: StructureGrid, base: StructureGrid, [x, y, z]: V3) {
  const [w, h, d] = grid.size;
  for (let dy = Math.max(0, y - 1); dy <= Math.min(h - 1, y + 1); dy++)
    for (let dz = Math.max(0, z - 1); dz <= Math.min(d - 1, z + 1); dz++)
      for (let dx = Math.max(0, x - 1); dx <= Math.min(w - 1, x + 1); dx++) {
        const at = (dy * d + dz) * w + dx;
        if (readCell(grid.voxels, at) !== readCell(base.voxels, at)) return false;
      }
  return true;
}

function trimEmitter(ctx: MeshCtx, scratch: NonFullScratch, base?: StructureGrid): TrimBoxEmitter {
  const { grid, lighting } = ctx;
  if (!grid.rooms.length || ctx.maxY !== grid.size[1])
    return (...args) => emitStructureTrimBox(ctx, scratch, ...args);
  const previous = base && trimBoxes.get(base);
  const current = new Map<string, TrimBox>();
  trimBoxes.set(grid, current);
  return (pos, sample, spec, tile, skip, support) => {
    const key = JSON.stringify([pos, sample, spec, tile, skip, support]);
    const old = previous?.get(key);
    const sky = sampleSkyVisibility(lighting, ...sample);
    const layer = spec.layer ?? 'opaque';
    let box = old;
    if (!box || !base || sky !== box.sky || !sameNeighbors(grid, base, sample)) {
      const batches = new BatchStore();
      emitStructureTrimBox({ ...ctx, batches }, scratch, pos, sample, spec, tile, skip, support);
      box = { sky, mesh: readableMeshBatch(batches.get(layer, tile)) };
    }
    current.set(key, box);
    appendPackedBatch(ctx.batches.get(layer, tile), box.mesh);
    return box.mesh.indices.length / 6;
  };
}

export const emitArchitecturalTrims = (
  ctx: MeshCtx,
  scratch: NonFullScratch,
  profile: TrimProfile = resolveStructureTrimProfile(ctx.grid),
  articulatedGables?: Set<string>,
  base?: StructureGrid,
): number => {
  return emitTrimBoxes(
    ctx,
    trimEmitter(ctx, scratch, base),
    structureStrutEmitter(ctx, scratch),
    profile,
    articulatedGables,
  );
};

/** Visits the same architectural boxes before target-specific tessellation. */
const emitTrimBoxes = (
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

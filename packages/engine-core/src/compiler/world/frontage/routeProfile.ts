/**
 * Post-search street geometry and elevation rules: corner 1-tick clamping, stair flights and
 * level landings, self-doubling checks, and bank coasting checks.
 */
import { cellAt, gridIndex, headingOf, lieOf, relaxBoundedTicks, straightRuns } from './grid';
import { arcOf, forEachStreetCell, widthProfile } from './crossSection';
import {
  DIAGONAL,
  TURN,
  cellOf,
  ensureStep,
  headingAt,
  tooNear,
  type RouterWorkspace,
  type StepCache,
} from './routerState';
import type { Cell2, StreetClass, WalkCell } from './types';

export interface RouteEnds {
  readonly startY: number;
  readonly goalY?: number;
  /** The heights climbed through to reach the start, and past the goal, on the streets joined. */
  readonly lead?: readonly number[];
  readonly tail?: readonly number[];
  /** How much further than straight a way to the goal may go; no limit when none is said. */
  readonly detour?: number;
  /** Pieces of the same path laid before, which this one may only leave, never meet again. */
  readonly behind?: readonly (readonly WalkCell[])[];
}
/** Cells of the later of two stretches of one route that run side by side. */
export const doublingBack = (
  ws: RouterWorkspace,
  width: number,
  start: Cell2,
  goalIdx: number,
  cells: readonly WalkCell[],
): number[] => {
  const runs = straightRuns(cells, width);
  for (let j = 1; j < runs.length; j += 1) {
    const b = runs[j]!;
    // Parallels a diagonal apart are closer than their difference says.
    const unit = b.lie % 2 === 0 ? 1 : DIAGONAL;
    const beside = runs.slice(0, j).some((a) => {
      const apart = Math.abs(a.lat - b.lat) / unit - width;
      return (
        a.lie === b.lie && apart < ws.spacing && Math.min(a.to, b.to) > Math.max(a.from, b.from)
      );
    });
    if (!beside) continue;
    const ends = [goalIdx, gridIndex(ws.grid, start.x, start.z)];
    return cells
      .slice(b.first, b.last + 1)
      .map((c) => gridIndex(ws.grid, c.x, c.z))
      .filter((i) => !ends.includes(i));
  }
  return [];
};
/** Grid cells the strips of `behind` cover, further than one width from `start`. */
export const ownCells = (
  ws: RouterWorkspace,
  width: number,
  start: Cell2,
  behind?: readonly (readonly WalkCell[])[],
): Set<number> => {
  const out = new Set<number>();
  const street = { profile: widthProfile(width) };
  for (const line of behind ?? []) {
    if (line.length === 0) continue;
    forEachStreetCell({ line, along: arcOf(line), street }, 0, (x, z) => {
      if (Math.max(Math.abs(x - start.x), Math.abs(z - start.z)) >= width)
        out.add(gridIndex(ws.grid, x, z));
    });
  }
  return out;
};
/**
 * Cells of a route that come near water without crossing it: the clearance is given up only on
 * the straight way onto a bridge and off it.
 */
export const coasting = (
  ws: RouterWorkspace,
  street: StreetClass,
  cells: readonly WalkCell[],
): number[] => {
  const { grid, pubState, shore } = ws;
  const tight = cells.map((c, i) => {
    const heading = i > 0 ? headingOf(cells[i - 1]!, c) : headingOf(c, cells[i + 1] ?? c);
    const own = pubState[gridIndex(grid, c.x, c.z)] === 0;
    return own && tooNear(grid, shore, street, c, lieOf(Math.max(0, heading)));
  });
  const wet = (i: number) => {
    const c = cells[i];
    return c !== undefined && grid.water[gridIndex(grid, c.x, c.z)] !== 0;
  };
  const crosses = (from: number, step: number) => {
    let i = from;
    while (tight[i] && !wet(i)) i += step;
    return wet(i);
  };
  return cells.flatMap((c, i) =>
    tight[i] && !wet(i) && !crosses(i, -1) && !crosses(i, 1) ? [gridIndex(grid, c.x, c.z)] : [],
  );
};
/**
 * Keeps overlapping cross-sections near a turn within a 1-tick band to prevent 2-tick cliffs.
 * The corners with the least room are laid first, each in the band nearest its ground that still
 * lets the whole route climb one tick a cell; false when a corner has none.
 */
const clampCornerBand = (
  headings: readonly number[],
  los: number[],
  his: number[],
  tgt: readonly number[],
  rad: number,
): boolean => {
  const corners = [...headings.keys()].flatMap((i) => {
    if (i + 1 >= headings.length || headings[i] === headings[i + 1]) return [];
    const j0 = Math.max(0, i - rad);
    const j1 = Math.min(headings.length - 1, i + rad);
    const room = Math.min(...his.slice(j0, j1 + 1)) - Math.max(...los.slice(j0, j1 + 1));
    return [{ i, j0, j1, room }];
  });
  for (const { i, j0, j1 } of corners.sort((a, b) => a.room - b.room || a.i - b.i)) {
    const most = Math.max(...los.slice(j0, j1 + 1));
    const least = Math.min(...his.slice(j0, j1 + 1));
    const within = (values: number[], at: (v: number) => number) =>
      values.map((v, j) => (j < j0 || j > j1 ? v : at(v)));
    const bands = Array.from({ length: Math.max(0, least - most + 2) }, (_, k) => most - 1 + k);
    bands.sort((a, b) => Math.abs(a - tgt[i]!) - Math.abs(b - tgt[i]!) || a - b);
    let laid = false;
    for (const band of bands) {
      const lo = within(los, (v) => Math.max(v, band));
      const hi = within(his, (v) => Math.min(v, band + 1));
      if (relaxBoundedTicks(lo, hi, tgt) === null) continue;
      los.splice(0, los.length, ...lo);
      his.splice(0, his.length, ...hi);
      laid = true;
      break;
    }
    if (!laid) return false;
  }
  return true;
};
/** The first step by which a climb has run longer than a flight, or -1. */
export const overlong = (ticks: readonly number[], flight: number, landing: number): number => {
  let first = -1;
  let level = 0;
  for (let i = 1; i < ticks.length; i += 1) {
    if (ticks[i] === ticks[i - 1]) {
      level += 1;
      if (level >= landing) first = -1;
      continue;
    }
    level = 0;
    if (first < 0) first = i;
    if (i - first >= flight) return i;
  }
  return -1;
};
/**
 * Heights in flights: where a climb would run longer than the class's flight, a level landing
 * comes first, also where the climb of a joined street counts on. Of the landing lengths the class
 * allows, the one that keeps the street nearest its ground, the longer one on a tie.
 */
const inFlights = (
  los: readonly number[],
  his: readonly number[],
  tgt: readonly number[],
  { flight, landing: [short, long] }: StreetClass,
  { lead = [], tail = [] }: RouteEnds,
): number[] | null => {
  const past = (ticks: readonly number[]) => overlong([...lead, ...ticks, ...tail], flight, short);
  let best: number[] | null = null;
  let least = Infinity;
  for (let length = long; length >= short; length -= 1) {
    const rise: number[] = [];
    let ticks = relaxBoundedTicks(los, his, tgt, rise);
    let at = ticks ? past(ticks) : -1;
    if (ticks && at < 0) return ticks;
    while (ticks && at >= 0) {
      // The landing lies on this stretch, also when the limit passes at or beyond one of its ends.
      const from = Math.max(1, Math.min(at - lead.length, ticks.length - length));
      let added = false;
      for (let i = from; i < from + length; i += 1) {
        added ||= rise[i] !== 0;
        rise[i] = 0;
      }
      ticks = added ? relaxBoundedTicks(los, his, tgt, rise) : null;
      at = ticks ? past(ticks) : -1;
    }
    const off = ticks?.reduce((sum, tick, i) => sum + Math.abs(tick - tgt[i]!), 0) ?? Infinity;
    if (off < least) [best, least] = [ticks, off];
  }
  return best;
};
/** The heights of a found route; where no ticks fit, the cells it turns on. */
export const rebuildProfile = (
  ws: RouterWorkspace,
  cache: StepCache,
  street: StreetClass,
  goalSt: number,
  ends: RouteEnds,
): { cells: WalkCell[] } | { turns: number[] } => {
  const rev: number[] = [];
  for (let st = goalSt; st >= 0; st = ws.search.parent[st]!) rev.push(st);
  rev.reverse();
  const los: number[] = [];
  const his: number[] = [];
  const tgt: number[] = [];
  const pts: Cell2[] = [];
  for (let i = 0; i < rev.length; i += 1) {
    const dir = headingAt(ws, rev[i]!);
    const { x, z } = cellAt(ws.grid, cellOf(ws, rev[i]!));
    const turns = i > 0 && i + 1 < rev.length && dir !== headingAt(ws, rev[i + 1]!);
    const slot = ensureStep(ws, cache, x, z, turns ? TURN : lieOf(dir));
    let lo = cache.lo[slot]!;
    let hi = cache.hi[slot]!;
    const fixed = i === 0 ? ends.startY : i === rev.length - 1 ? ends.goalY : undefined;
    if (fixed !== undefined) {
      lo = Math.max(lo, fixed);
      hi = Math.min(hi, fixed);
    }
    los.push(lo);
    his.push(hi);
    tgt.push(cache.target[slot]!);
    pts.push({ x, z });
  }
  const headings = rev.map((st) => headingAt(ws, st));
  // An eighth turns the inner edge by less than the half width, so that much level is enough.
  const rad = Math.max(Math.abs(cache.loOff), cache.hiOff);
  const laid = clampCornerBand(headings, los, his, tgt, rad);
  const ticks = laid ? inFlights(los, his, tgt, street, ends) : null;
  if (ticks) return { cells: pts.map((p, i) => ({ x: p.x, z: p.z, y: ticks[i]! })) };
  const turned = pts.filter((_, i) => i > 0 && headings[i] !== headings[i + 1]);
  return { turns: turned.slice(0, -1).map((p) => gridIndex(ws.grid, p.x, p.z)) };
};

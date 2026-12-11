import type { WorldStreetwallSpec } from '../../../project/world/boulevard/contract';
import type { WorldPlacementFacing } from '../contract';
import type { BoulevardSection, BoulevardSide } from './boulevard/contract';

/** Resolved module widths the planner packs: podium widths along the frontage, shaft width, depth. */
export interface StreetwallModules {
  readonly podiumWidths: readonly number[];
  readonly shaftWidth: number;
  readonly depth: number;
}

export interface StreetwallLot {
  readonly side: BoulevardSide;
  /** Order along the frontage (from `section.from` to `section.to`) on this side. */
  readonly index: number;
  /** `[start, end]` stations of the podium along the boulevard axis. */
  readonly station: readonly [number, number];
  /** Index into `spec.podiums`. */
  readonly podium: number;
  /** Index into `spec.variants` (the shaft design). */
  readonly variant: number;
  readonly floors: number;
  /** Shaft offset in blocks from the podium's local min-x edge. */
  readonly anchor: number;
  /** Podium centre in world XZ. */
  readonly center: readonly [number, number];
  /** Lateral span `[near, far]` of the podium, measured outward from the boulevard axis. */
  readonly lateral: readonly [number, number];
  /** Facing whose front (+z local) points at the boulevard axis. */
  readonly facingDeg: WorldPlacementFacing;
}

interface StreetwallPlan {
  readonly lots: readonly StreetwallLot[];
  /** Podium continuity per side (`[left, right]`) over the frontage with crossings excluded. */
  readonly continuity: readonly [number, number];
}

type Span = readonly [number, number];

const mix = (seed: number, a: number, b: number): number => {
  let h = (seed ^ Math.imul(a + 1, 0x9e3779b1) ^ Math.imul(b + 7, 0x85ebca6b)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
};

/** Clipped, sorted, merged crossing zebra exclusion intervals within `[0, section.length]`. */
const crossingExclusions = (section: BoulevardSection): readonly Span[] => {
  const length = Math.max(0, section.length);
  const clipped: [number, number][] = [];
  for (const c of section.crossings) {
    const a = Math.max(0, c.station - c.zebraWidth / 2);
    const b = Math.min(length, c.station + c.zebraWidth / 2);
    if (b > a) clipped.push([a, b]);
  }
  clipped.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const merged: [number, number][] = [];
  for (const [a, b] of clipped) {
    const prev = merged[merged.length - 1];
    if (prev && a <= prev[1]) prev[1] = Math.max(prev[1], b);
    else merged.push([a, b]);
  }
  return merged;
};

/** Buildable integer station runs of the frontage between canonical crossing exclusions. */
const frontageRuns = (length: number, exclusions: readonly Span[]) => {
  const runs: { span: Span; atStart: boolean; atEnd: boolean }[] = [];
  let cursor = 0;
  let afterCrossing = false;
  for (const [z0, z1] of [...exclusions, [length, length] as Span]) {
    const a = Math.ceil(cursor);
    const b = Math.floor(Math.min(z0, length));
    const atEnd = z0 < length;
    if (b > a) runs.push({ span: [a, b], atStart: afterCrossing, atEnd });
    cursor = Math.max(cursor, z1);
    afterCrossing = true;
  }
  return runs;
};

interface RunPack {
  readonly wide: number;
  readonly narrow: number;
}

/** Lot mix with the most podium coverage in `length`; ties keep fewer lots (fewer gaps). */
const bestPack = (length: number, wideW: number, narrowW: number, gapMin: number): RunPack => {
  let best: RunPack = { wide: 0, narrow: 0 };
  let bestCover = 0;
  for (let k = 1; k * narrowW + (k - 1) * gapMin <= length; k += 1) {
    const room = length - (k - 1) * gapMin - k * narrowW;
    const wide = wideW > narrowW ? Math.min(k, Math.floor(room / (wideW - narrowW))) : k;
    const cover = wide * wideW + (k - wide) * narrowW;
    if (cover > bestCover) {
      bestCover = cover;
      best = { wide, narrow: k - wide };
    }
  }
  return best;
};

interface RunLayout {
  readonly widths: readonly number[];
  readonly starts: readonly number[];
}

/** Places a run's lots: gaps start at `gapMin`, slack widens gaps up to `gapMax`, the rest forecourts. */
const layoutRun = (
  run: { span: Span; atStart: boolean; atEnd: boolean },
  modules: StreetwallModules,
  gap: Span,
): RunLayout => {
  const wideW = Math.max(...modules.podiumWidths);
  const narrowW = Math.min(...modules.podiumWidths);
  const length = run.span[1] - run.span[0];
  const { wide, narrow } = bestPack(length, wideW, narrowW, gap[0]);
  const k = wide + narrow;
  const widths = Array.from({ length: k }, (_, i) =>
    Math.floor(((i + 1) * narrow) / k) > Math.floor((i * narrow) / k) ? narrowW : wideW,
  );
  const gaps = Math.max(0, k - 1);
  const slack = length - widths.reduce((s, w) => s + w, 0) - gaps * gap[0];
  const extra = Math.min(slack, gaps * (gap[1] - gap[0]));
  const forecourt = slack - extra;
  const lead = run.atStart ? (run.atEnd ? Math.floor(forecourt / 2) : forecourt) : 0;
  const starts: number[] = [];
  let cursor = run.span[0] + lead;
  widths.forEach((w, i) => {
    starts.push(cursor);
    const share = Math.floor(extra / gaps) + (i < extra % gaps ? 1 : 0);
    cursor += w + gap[0] + (i < gaps ? share : 0);
  });
  return { widths, starts };
};

const nextFloors = (spec: WorldStreetwallSpec, seed: number, i: number, prev: number): number => {
  const [lo, hi] = spec.floors;
  const f = lo + (mix(seed, i, 11) % (hi - lo + 1));
  if (f !== prev) return f;
  return f === hi ? lo : f + 1;
};

const facingToward = (dx: number, dz: number): WorldPlacementFacing => {
  const deg = (Math.round((Math.atan2(dx, dz) * 180) / Math.PI / 90) * 90 + 360) % 360;
  return deg as WorldPlacementFacing;
};

interface SideFrame {
  readonly side: BoulevardSide;
  readonly sign: number;
  readonly near: number;
  readonly seed: number;
}

const sideFrame = (section: BoulevardSection, i: 0 | 1, seed: number): SideFrame => {
  const [p0] = section.frontage.polylines[i];
  const lat =
    (p0[0] - section.from[0]) * section.right[0] + (p0[1] - section.from[1]) * section.right[1];
  const sign = Math.sign(lat) || (i === 0 ? -1 : 1);
  return {
    side: i === 0 ? 'left' : 'right',
    sign,
    near: Math.ceil(Math.abs(lat)),
    seed: mix(seed, i, 3),
  };
};

const buildLot = (
  section: BoulevardSection,
  frame: SideFrame,
  modules: StreetwallModules,
  at: {
    index: number;
    start: number;
    width: number;
    podium: number;
    floors: number;
    variant: number;
  },
): StreetwallLot => {
  const mid = at.start + at.width / 2;
  const lateral = frame.sign * (frame.near + modules.depth / 2);
  const slack = at.width - modules.shaftWidth;
  const anchorPick = mix(frame.seed, at.index, 29) % 3;
  return {
    side: frame.side,
    index: at.index,
    station: [at.start, at.start + at.width],
    podium: at.podium,
    variant: at.variant,
    floors: at.floors,
    anchor: slack <= 0 ? 0 : [0, Math.floor(slack / 2), slack][anchorPick]!,
    center: [
      section.from[0] + section.axis[0] * mid + section.right[0] * lateral,
      section.from[1] + section.axis[1] * mid + section.right[1] * lateral,
    ],
    lateral: [frame.near, frame.near + modules.depth],
    facingDeg: facingToward(-frame.sign * section.right[0], -frame.sign * section.right[1]),
  };
};

const planSide = (
  section: BoulevardSection,
  spec: WorldStreetwallSpec,
  modules: StreetwallModules,
  frame: SideFrame,
  exclusions: readonly Span[],
): StreetwallLot[] => {
  const lots: StreetwallLot[] = [];
  const v0 = mix(frame.seed, 0, 17) % spec.variants.length;
  let floors = -1;
  for (const run of frontageRuns(section.length, exclusions)) {
    const { widths, starts } = layoutRun(run, modules, spec.gap);
    widths.forEach((width, i) => {
      const index = lots.length;
      floors = nextFloors(spec, frame.seed, index, floors);
      const podium = modules.podiumWidths.indexOf(width);
      const variant = (v0 + index) % spec.variants.length;
      lots.push(
        buildLot(section, frame, modules, {
          index,
          start: starts[i]!,
          width,
          podium,
          floors,
          variant,
        }),
      );
    });
  }
  return lots;
};

const continuityOf = (
  length: number,
  exclusions: readonly Span[],
  lots: readonly StreetwallLot[],
): number => {
  const crossed = exclusions.reduce((s, [a, b]) => s + (b - a), 0);
  const available = Math.max(0, length - crossed);
  if (available <= 0) return 0;
  const covered = lots.reduce((s, l) => s + l.station[1] - l.station[0], 0);
  return covered / available;
};

/**
 * Deterministic continuous office streetwall on both frontages of a boulevard. Reads only
 * `section.frontage` (lateral line) and `section.crossings` (excluded spans); packs 4-8 m spaced
 * podium lots for maximum continuity, cadences floors with no equal neighbours and cycles shafts.
 */
export const planStreetwall = (
  section: BoulevardSection,
  spec: WorldStreetwallSpec,
  modules: StreetwallModules,
  seed: number,
): StreetwallPlan => {
  const exclusions = crossingExclusions(section);
  const left = planSide(section, spec, modules, sideFrame(section, 0, seed), exclusions);
  const right = planSide(section, spec, modules, sideFrame(section, 1, seed), exclusions);
  return {
    lots: [...left, ...right],
    continuity: [
      continuityOf(section.length, exclusions, left),
      continuityOf(section.length, exclusions, right),
    ],
  };
};

import { indexRoute, type RouteIndex } from './roadSamples';
import type { ResolvedBridgePlan } from './bridgeSynth';
import {
  arcLength2d,
  isNearBridge,
  pickGentleDetour,
  sampleSafeElev,
  type Pt2,
  type SwitchbackOpts,
} from './roadDetour';
import { resampleByArcLength2d } from './roadSpline';
import { isWaterCell, worldGridIndex } from './walkability';

const isGateCliffUnlocked = (
  p: Pt2,
  pts: readonly Pt2[],
  opts: SwitchbackOpts,
  firstEndY: number,
  lastEndY: number,
): boolean => {
  if (opts.maxSlope <= 0.3) return false;
  const curY = sampleSafeElev(p, opts);
  const nearFirst =
    Math.hypot(p[0] - pts[0]![0], p[1] - pts[0]![1]) <= 6.5 && Math.abs(curY - firstEndY) > 1.5;
  const nearLast =
    Math.hypot(p[0] - pts[pts.length - 1]![0], p[1] - pts[pts.length - 1]![1]) <= 6.5 &&
    Math.abs(curY - lastEndY) > 1.5;
  return nearFirst || nearLast;
};

const buildAnchorMask = (
  pts: readonly Pt2[],
  plans: readonly ResolvedBridgePlan[],
  opts: SwitchbackOpts,
  route: RouteIndex,
): boolean[] => {
  const firstEndY = sampleSafeElev(pts[0]!, opts);
  const lastEndY = sampleSafeElev(pts[pts.length - 1]!, opts);
  return pts.map((p, i) => {
    if (i === 0 || i === pts.length - 1) return true;
    const idx = worldGridIndex(opts, p[0], p[1]);
    if (opts.lockedPads[idx] === 1) {
      return opts.buildings[idx] === 1 || !isGateCliffUnlocked(p, pts, opts, firstEndY, lastEndY);
    }
    if (isWaterCell(opts.heights, opts.waterLevel, opts.seaLevel, idx)) return true;
    if (opts.riverMask[idx]! >= 0.08 || plans.some((b) => isNearBridge(p, b))) return true;
    return route.anchored(p, i);
  });
};

const findSlopeBottleNeckAnchor = (
  pts2d: readonly Pt2[],
  i: number,
  j: number,
  limitSlope: number,
  opts: SwitchbackOpts,
): number => {
  if (opts.maxSlope <= 0.3 || j - i < 10) return j;
  const yB = sampleSafeElev(pts2d[j]!, opts);
  let [bestK, bestExcess, remLen] = [j, 0, 0];
  for (let k = j - 1; k > i + 2; k -= 1) {
    remLen += Math.hypot(pts2d[k + 1]![0] - pts2d[k]![0], pts2d[k + 1]![1] - pts2d[k]![1]);
    const chordK = Math.hypot(pts2d[j]![0] - pts2d[k]![0], pts2d[j]![1] - pts2d[k]![1]);
    if (remLen < 12 || chordK < 14) continue;
    const excess = Math.abs(yB - sampleSafeElev(pts2d[k]!, opts)) / remLen - limitSlope;
    if (excess > bestExcess) {
      bestExcess = excess;
      bestK = k;
    }
  }
  return bestK;
};

const findStraightSubSpanEnd = (span: readonly Pt2[]): number => {
  let bestIdx = Math.floor(span.length * 0.5);
  let bestChord = 0;
  for (let m = Math.floor(span.length * 0.35); m <= Math.floor(span.length * 0.72); m += 1) {
    const chord = Math.hypot(span[m]![0] - span[0]![0], span[m]![1] - span[0]![1]);
    if (chord > bestChord) {
      bestChord = chord;
      bestIdx = m;
    }
  }
  return bestIdx;
};

const sampleDeckEndElev = (
  pt: Pt2,
  raw: number,
  plans: readonly ResolvedBridgePlan[],
  opts: SwitchbackOpts,
): number => {
  const hit = plans.find((pl) => isNearBridge(pt, pl));
  if (!hit) return raw;
  const dot = (pt[0] - hit.at[0]) * hit.direction[0] + (pt[1] - hit.at[1]) * hit.direction[1];
  const half = hit.span * 0.5 * (dot >= 0 ? 1 : -1);
  return sampleSafeElev(
    [hit.at[0] + hit.direction[0] * half, hit.at[1] + hit.direction[1] * half],
    opts,
  );
};

const anchorSpanElevs = (
  a: Pt2,
  b: Pt2,
  plans: readonly ResolvedBridgePlan[],
  opts: SwitchbackOpts,
): readonly [number, number] => {
  const [rawA, rawB] = [sampleSafeElev(a, opts), sampleSafeElev(b, opts)];
  const [da, db] = [
    sampleDeckEndElev(a, rawA, plans, opts),
    sampleDeckEndElev(b, rawB, plans, opts),
  ];
  return Math.abs(db - da) > Math.abs(rawB - rawA) ? [da, db] : [rawA, rawB];
};

interface DetourSearch {
  readonly targetSlope: number;
  readonly goalSlope: number;
  readonly plans: readonly ResolvedBridgePlan[];
  readonly opts: SwitchbackOpts;
  readonly route: RouteIndex;
}

const measureSpan = (pts: readonly Pt2[], i: number, j: number, search: DetourSearch) => {
  const span = pts.slice(i, j + 1);
  const len = arcLength2d(span);
  const [yStart, yEnd] = anchorSpanElevs(pts[i]!, pts[j]!, search.plans, search.opts);
  return { span, i, j, len, yStart, yEnd, dy: Math.abs(yEnd - yStart) };
};

const lengthenSteepSpan = (
  measured: ReturnType<typeof measureSpan>,
  dy: number,
  search: DetourSearch,
): readonly Pt2[] => {
  const { span, i, j, len, yStart, yEnd } = measured;
  const { targetSlope, goalSlope, plans, opts, route } = search;
  const others = route.excluding(i, j);
  const fullGoal = pickGentleDetour(span, dy / goalSlope, yStart, yEnd, others, plans, opts);
  if (fullGoal !== span || opts.maxSlope === 0.3) return fullGoal;
  const full = pickGentleDetour(span, dy / targetSlope, yStart, yEnd, others, plans, opts);
  if (full !== span || opts.maxSlope <= 0.3) return full;
  const m = findStraightSubSpanEnd(span);
  if (m < 5 || len >= dy / (opts.maxSlope * 0.96)) return span;
  const sub = span.slice(0, m + 1);
  const subLen = arcLength2d(sub);
  const extraNeed = dy / targetSlope - (len - subLen);
  const subOthers = route.excluding(i, j, i + m + 6);
  const bent = pickGentleDetour(
    sub,
    Math.max(subLen + 4, extraNeed),
    sampleSafeElev(sub[0]!, opts),
    sampleSafeElev(sub[sub.length - 1]!, opts),
    subOthers,
    plans,
    opts,
  );
  return bent === sub ? span : [...bent, ...span.slice(m + 1)];
};

const tryLengthenSuffix = (
  pts2d: readonly Pt2[],
  start: number,
  end: number,
  search: DetourSearch,
): boolean => {
  const { targetSlope, goalSlope, plans, opts, route } = search;
  if (end - start < 4) return false;
  const sub = pts2d.slice(start, end + 1);
  const subLen = arcLength2d(sub);
  if (subLen < 4) return false;
  const [yA, yB] = [sampleSafeElev(sub[0]!, opts), sampleSafeElev(sub[sub.length - 1]!, opts)];
  const dy = Math.max(Math.abs(yB - yA), subLen * targetSlope * 1.15);
  const others = route.excluding(start, end);
  return (
    pickGentleDetour(sub, dy / goalSlope, yA, yB, others, plans, opts) !== sub ||
    pickGentleDetour(sub, dy / targetSlope, yA, yB, others, plans, opts) !== sub
  );
};

const pickSteepSplit = (
  split: number,
  pts2d: readonly Pt2[],
  i: number,
  j: number,
  search: DetourSearch,
): number => {
  for (const k of [split, Math.floor((i + split) * 0.5)]) {
    if (k > i && tryLengthenSuffix(pts2d, k, j, search)) {
      return k;
    }
  }
  return j;
};

const appendGentleSpan = (
  pts2d: readonly Pt2[],
  i: number,
  anchors: readonly boolean[],
  search: DetourSearch,
  out: Pt2[],
): number => {
  const { opts, targetSlope } = search;
  let j = i + 1;
  while (j < pts2d.length - 1 && !anchors[j]) j += 1;
  let measured = measureSpan(pts2d, i, j, search);
  let forceDetour = false;
  if (measured.len > 0 && measured.dy / measured.len <= targetSlope) {
    const split = findSlopeBottleNeckAnchor(pts2d, i, j, opts.maxSlope * 1.02, opts);
    if (split < j) {
      const next = pickSteepSplit(split, pts2d, i, j, search);
      forceDetour = next === j;
      if (!forceDetour) measured = measureSpan(pts2d, i, next, search);
    }
  }
  const { span, len, dy } = measured;
  const effDy = forceDetour ? Math.max(dy, len * targetSlope * 1.2) : dy;
  if (measured.j - i >= 4 && len >= 4 && effDy / len > targetSlope) {
    const bent = lengthenSteepSpan(measured, effDy, search);
    const nextPts = resampleByArcLength2d(bent, Math.max(1, opts.cellSize));
    out.push(...nextPts.slice(1));
  } else {
    out.push(...span.slice(1));
  }
  return measured.j;
};

/** Lengthens over-steep overland spans between locked portals/bridges via dry S-curve switchbacks. */
export const ensureGentleSpans = (
  pts2d: readonly Pt2[],
  plans: readonly ResolvedBridgePlan[],
  opts: SwitchbackOpts,
): readonly Pt2[] => {
  if (pts2d.length < 6) return pts2d;
  const route = indexRoute(pts2d, opts);
  const anchors = buildAnchorMask(pts2d, plans, opts, route);
  const out: Pt2[] = [pts2d[0]!];
  const targetSlope = Math.max(0.05, opts.maxSlope * 0.94);
  const goalSlope = Math.max(0.045, opts.maxSlope * 0.8);
  const search = { opts, plans, route, targetSlope, goalSlope };
  let i = 0;
  while (i < pts2d.length - 1) {
    i = appendGentleSpan(pts2d, i, anchors, search, out);
    route.accept(out);
  }
  return out;
};

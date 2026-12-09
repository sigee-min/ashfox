const MAX_RECOVERY_PROBES = 12;
const RECOVERY_CHECKS_PER_KEY = 12;
const MAX_LOCAL_BACKTRACK = 16;
const MAX_LOCAL_WINDOW = 64;
const MAX_LOCAL_STEP = 16;

export interface FallbackDecimationFailure {
  readonly kind: 'non_monotonic_endpoints' | 'unrecoverable_segment' | 'invalid_final_edge';
  readonly segmentStart: number;
  readonly segmentEnd: number;
  readonly failedAt: number;
  readonly nextCandidate: number;
  readonly budgetExhausted: boolean;
}

type FallbackDecimationResult =
  { readonly ok: true } | { readonly ok: false; readonly failure: FallbackDecimationFailure };

interface Float32Buckets {
  readonly offset: number;
  readonly start: Int32Array;
  readonly end: Int32Array;
}

interface FallbackContext {
  readonly isValid: (start: number, end: number) => boolean;
  readonly buckets: Float32Buckets;
  readonly end: number;
  readonly endBucketStart: number;
  recoveryChecks: number;
}

const buildFloat32Buckets = (
  times: readonly number[],
  segStart: number,
  segEnd: number,
): Float32Buckets => {
  const len = segEnd - segStart + 1;
  const start = new Int32Array(len);
  const end = new Int32Array(len);
  let runStart = 0;
  let runF32 = Math.fround(times[segStart]!);
  for (let i = 1; i <= len; i += 1) {
    const f32 = i < len ? Math.fround(times[segStart + i]!) : Number.NaN;
    if (f32 === runF32) continue;
    const absStart = segStart + runStart;
    const absEnd = segStart + i - 1;
    for (let j = runStart; j < i; j += 1) {
      start[j] = absStart;
      end[j] = absEnd;
    }
    runStart = i;
    runF32 = f32;
  }
  return { offset: segStart, start, end };
};

const probeValidSegment = (ctx: FallbackContext, start: number, end: number): boolean => {
  if (ctx.recoveryChecks <= 0) return false;
  const span =
    ctx.buckets.end[end - ctx.buckets.offset]! - ctx.buckets.start[start - ctx.buckets.offset]!;
  ctx.recoveryChecks -= Math.max(1, span);
  return ctx.isValid(start, end);
};

const findGreedyStepEnd = (ctx: FallbackContext, cur: number, initialLo: number): number => {
  const maxInterior = ctx.endBucketStart - 1;
  let lo = initialLo;
  let step = Math.max(4, (initialLo - cur) * 2);
  while (cur + step <= maxInterior && ctx.isValid(cur, cur + step)) {
    lo = cur + step;
    step *= 2;
  }
  if (lo < maxInterior && cur + step > maxInterior && ctx.isValid(cur, maxInterior)) {
    lo = maxInterior;
  }
  if (lo >= maxInterior) {
    return ctx.isValid(cur, ctx.end) ? ctx.end : maxInterior;
  }
  let hi = Math.min(maxInterior, cur + step);
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (ctx.isValid(cur, mid)) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return lo;
};

const selectFallbackEnd = (ctx: FallbackContext, cur: number, minNext: number): number => {
  const maxInterior = ctx.endBucketStart - 1;
  if (minNext === maxInterior) {
    return ctx.isValid(cur, ctx.end) ? ctx.end : minNext;
  }
  if (!ctx.isValid(cur, minNext + 1)) return minNext;
  return findGreedyStepEnd(ctx, cur, minNext + 1);
};

const findValidTarget = (ctx: FallbackContext, from: number, minTarget: number): number => {
  const maxInterior = ctx.endBucketStart - 1;
  if (minTarget > maxInterior) {
    return probeValidSegment(ctx, from, ctx.end) ? ctx.end : -1;
  }
  const limit = Math.min(maxInterior, minTarget + MAX_RECOVERY_PROBES - 1);
  for (let cand = minTarget; cand <= limit; cand += 1) {
    if (probeValidSegment(ctx, from, cand)) return cand;
  }
  const afterBucket = ctx.buckets.end[minTarget - ctx.buckets.offset]! + 1;
  if (
    afterBucket > limit &&
    afterBucket <= maxInterior &&
    probeValidSegment(ctx, from, afterBucket)
  ) {
    return afterBucket;
  }
  if (
    (limit === maxInterior || afterBucket >= ctx.endBucketStart) &&
    probeValidSegment(ctx, from, ctx.end)
  ) {
    return ctx.end;
  }
  return -1;
};

const canEscapeFrom = (ctx: FallbackContext, key: number): boolean => {
  if (key >= ctx.end) return true;
  const bEnd = ctx.buckets.end[key - ctx.buckets.offset]!;
  const escape = bEnd + 1 >= ctx.endBucketStart ? ctx.end : bEnd + 1;
  if (probeValidSegment(ctx, key, escape)) return true;
  return escape < ctx.end && findValidTarget(ctx, key, escape + 1) >= 0;
};

const findBucketCandidate = (
  ctx: FallbackContext,
  prev: number,
  bStart: number,
  bEnd: number,
  skip: number,
): number => {
  let tried = 0;
  for (let cand = bEnd; cand >= bStart && tried < MAX_RECOVERY_PROBES; cand -= 1) {
    if (cand === skip) continue;
    tried += 1;
    if (probeValidSegment(ctx, prev, cand) && canEscapeFrom(ctx, cand)) return cand;
  }
  return -1;
};

const guardFloat32Bucket = (ctx: FallbackContext, cur: number, lo: number): number => {
  if (lo >= ctx.end) return lo;
  const idx = lo - ctx.buckets.offset;
  const bStart = ctx.buckets.start[idx]!;
  const bEnd = ctx.buckets.end[idx]!;
  if (bStart === bEnd && bEnd + 1 < ctx.endBucketStart) return lo;
  if (canEscapeFrom(ctx, lo)) return lo;
  const escape = bEnd + 1 >= ctx.endBucketStart ? ctx.end : bEnd + 1;
  if (ctx.isValid(cur, escape) && canEscapeFrom(ctx, escape)) return escape;
  const alt = findBucketCandidate(ctx, cur, bStart, bEnd, lo);
  if (alt >= 0) return alt;
  if (bStart - 1 > cur && ctx.isValid(cur, bStart - 1)) return bStart - 1;
  return lo;
};

const advanceFromValid = (ctx: FallbackContext, from: number, target: number): number =>
  target >= ctx.end ? ctx.end : guardFloat32Bucket(ctx, from, selectFallbackEnd(ctx, from, target));

const pickWindowDestination = (
  ctx: FallbackContext,
  anchor: number,
  winEnd: number,
  targetRel: number,
  reachable: Uint8Array,
): number => {
  const lastRel = winEnd - anchor;
  if (winEnd === ctx.end && reachable[lastRel] === 1) return lastRel;
  if (targetRel > lastRel) return -1;
  for (let rel = lastRel; rel >= targetRel; rel -= 1) {
    if (reachable[rel] === 1 && canEscapeFrom(ctx, anchor + rel)) return rel;
  }
  return -1;
};

const spliceLocalSubpath = (
  path: number[],
  anchorIdx: number,
  anchor: number,
  destRel: number,
  parent: Int32Array,
  end: number,
): number => {
  const reversed: number[] = [];
  for (let rel = destRel; rel > 0; rel = parent[rel]!) {
    reversed.push(anchor + rel);
  }
  path.length = anchorIdx + 1;
  for (let i = reversed.length - 1; i >= 0; i -= 1) {
    const node = reversed[i]!;
    if (node < end) path.push(node);
  }
  return anchor + destRel;
};

const relaxLocalWindowNode = (
  ctx: FallbackContext,
  anchor: number,
  i: number,
  n: number,
  reachable: Uint8Array,
  parent: Int32Array,
): void => {
  const absI = anchor + i;
  const jStart = Math.max(i + 1, ctx.buckets.end[absI - ctx.buckets.offset]! + 1 - anchor);
  const jLimit = Math.min(n - 1, jStart + MAX_LOCAL_STEP);
  for (let j = jStart; j <= jLimit; j += 1) {
    if (ctx.recoveryChecks <= 0) break;
    if (reachable[j] === 1) continue;
    const absJ = anchor + j;
    if (absJ >= ctx.endBucketStart && absJ < ctx.end) continue;
    if (!probeValidSegment(ctx, absI, absJ)) continue;
    reachable[j] = 1;
    parent[j] = i;
  }
};

const solveLocalWindow = (ctx: FallbackContext, path: number[], minTarget: number): number => {
  const cur = path[path.length - 1]!;
  let anchorIdx = path.length - 1;
  while (anchorIdx > 0 && cur - path[anchorIdx - 1]! <= MAX_LOCAL_BACKTRACK) {
    anchorIdx -= 1;
  }
  const anchor = path[anchorIdx]!;
  const requireEnd = minTarget >= ctx.endBucketStart;
  const winEnd = requireEnd ? ctx.end : Math.min(ctx.end, anchor + MAX_LOCAL_WINDOW);
  if (winEnd - anchor > MAX_LOCAL_WINDOW || (!requireEnd && minTarget > winEnd)) return -1;
  const n = winEnd - anchor + 1;
  const parent = new Int32Array(n).fill(-1);
  const reachable = new Uint8Array(n);
  reachable[0] = 1;
  for (let i = 0; i < n - 1; i += 1) {
    if (ctx.recoveryChecks <= 0) break;
    if (reachable[i] === 1) relaxLocalWindowNode(ctx, anchor, i, n, reachable, parent);
  }
  const targetRel = requireEnd ? n - 1 : minTarget - anchor;
  const destRel = pickWindowDestination(ctx, anchor, winEnd, targetRel, reachable);
  if (destRel < 0) return -1;
  return spliceLocalSubpath(path, anchorIdx, anchor, destRel, parent, ctx.end);
};

const repairFinalEdge = (ctx: FallbackContext, path: number[]): boolean => {
  const cur = path[path.length - 1]!;
  if (ctx.isValid(cur, ctx.end)) return true;
  if (path.length < 2) return false;
  if (solveLocalWindow(ctx, path, ctx.end) >= 0) return true;
  const prev = path[path.length - 2]!;
  const idx = cur - ctx.buckets.offset;
  const alt = findBucketCandidate(ctx, prev, ctx.buckets.start[idx]!, ctx.buckets.end[idx]!, cur);
  if (alt < 0 || !ctx.isValid(alt, ctx.end)) return false;
  path[path.length - 1] = alt;
  return true;
};

const tryAdjustBucketKey = (ctx: FallbackContext, path: number[], minNext: number): number => {
  if (path.length < 2) return -1;
  const cur = path[path.length - 1]!;
  const prev = path[path.length - 2]!;
  const idx = cur - ctx.buckets.offset;
  const alt = findBucketCandidate(ctx, prev, ctx.buckets.start[idx]!, ctx.buckets.end[idx]!, cur);
  if (alt < 0) return -1;
  const altTarget = ctx.isValid(alt, minNext) ? minNext : findValidTarget(ctx, alt, minNext + 1);
  if (altTarget < 0) return -1;
  path[path.length - 1] = alt;
  return advanceFromValid(ctx, alt, altTarget);
};

type RecoveryOutcome = 'continue' | 'done' | 'failed';

const recoverBlockedStep = (
  ctx: FallbackContext,
  path: number[],
  minNext: number,
): RecoveryOutcome => {
  const cur = path[path.length - 1]!;
  const target = findValidTarget(ctx, cur, minNext + 1);
  if (target >= 0) {
    const next = advanceFromValid(ctx, cur, target);
    if (next >= ctx.end) return 'done';
    path.push(next);
    return 'continue';
  }
  const solved = solveLocalWindow(ctx, path, minNext);
  if (solved >= 0) return solved >= ctx.end ? 'done' : 'continue';
  const adjusted = tryAdjustBucketKey(ctx, path, minNext);
  if (adjusted < 0) return 'failed';
  if (adjusted >= ctx.end) return 'done';
  path.push(adjusted);
  return 'continue';
};

const makeFailure = (
  kind: FallbackDecimationFailure['kind'],
  segmentStart: number,
  segmentEnd: number,
  failedAt: number,
  nextCandidate: number,
  budgetExhausted: boolean,
): FallbackDecimationResult => ({
  ok: false,
  failure: { kind, segmentStart, segmentEnd, failedAt, nextCandidate, budgetExhausted },
});

type StepResult =
  | { readonly status: 'continue' | 'done' }
  | { readonly status: 'failed'; readonly result: FallbackDecimationResult };

const stepFallbackPath = (ctx: FallbackContext, start: number, path: number[]): StepResult => {
  const cur = path[path.length - 1]!;
  const minNext = ctx.buckets.end[cur - start]! + 1;
  if (minNext >= ctx.endBucketStart) {
    if (repairFinalEdge(ctx, path)) return { status: 'done' };
    return {
      status: 'failed',
      result: makeFailure(
        'invalid_final_edge',
        start,
        ctx.end,
        path[path.length - 1]!,
        ctx.end,
        ctx.recoveryChecks <= 0,
      ),
    };
  }
  if (!ctx.isValid(cur, minNext)) {
    const outcome = recoverBlockedStep(ctx, path, minNext);
    if (outcome === 'failed') {
      return {
        status: 'failed',
        result: makeFailure(
          'unrecoverable_segment',
          start,
          ctx.end,
          path[path.length - 1]!,
          minNext,
          ctx.recoveryChecks <= 0,
        ),
      };
    }
    return { status: outcome };
  }
  const next = advanceFromValid(ctx, cur, minNext);
  if (next >= ctx.end) return { status: 'done' };
  path.push(next);
  return { status: 'continue' };
};

/**
 * O(K log K) Phase 2 fallback decimation with Float32-bucket guarding and bounded
 * recovery. Every committed edge (including the final edge) is validated against
 * Float32-encoded playback; returns a structured failure instead of emitting an
 * unvalidated edge when bounded recovery cannot find a valid path.
 */
export const decimateFallbackSegment = (
  times: readonly number[],
  start: number,
  end: number,
  retained: Uint8Array,
  isValid: (start: number, end: number) => boolean,
): FallbackDecimationResult => {
  if (!(Math.fround(times[end]!) > Math.fround(times[start]!))) {
    return makeFailure('non_monotonic_endpoints', start, end, start, end, false);
  }
  const buckets = buildFloat32Buckets(times, start, end);
  const ctx: FallbackContext = {
    isValid,
    buckets,
    end,
    endBucketStart: buckets.start[end - start]!,
    recoveryChecks: RECOVERY_CHECKS_PER_KEY * (end - start),
  };
  const path: number[] = [start];
  while (true) {
    const step = stepFallbackPath(ctx, start, path);
    if (step.status === 'failed') return step.result;
    if (step.status === 'done') break;
  }
  for (let i = 1; i < path.length; i += 1) {
    retained[path[i]!] = 1;
  }
  return { ok: true };
};

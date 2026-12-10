import type { MasterSpec } from './contract';
import { measureLufs } from './loudness';
import { initConditioner, runMonoConditioning, runStereoConditioning } from './masterCondition';
import { applyOutputAndLimiter } from './masterLimiter';
import { fail } from './validate';

const buildLoopWorkBuffer = (
  pcm: Float64Array,
  channels: 1 | 2,
  rate: number,
): { readonly work: Float64Array; readonly warmFrames: number; readonly frames: number } => {
  const frames = pcm.length / channels;
  const warmFrames = Math.min(frames * 2, Math.max(Math.round(rate * 0.5), 2400));
  const tailFrames = Math.min(frames, Math.round(rate * 0.05));
  const total = warmFrames + frames + tailFrames;
  const work = new Float64Array(total * channels);
  for (let i = 0; i < total; i += 1) {
    const src = (((i - warmFrames) % frames) + frames) % frames;
    work[i * channels] = pcm[src * channels]!;
    if (channels === 2) work[i * 2 + 1] = pcm[src * 2 + 1]!;
  }
  return { work, warmFrames, frames };
};

interface ConditionedPcm {
  readonly work: Float64Array;
  readonly padded: ReturnType<typeof buildLoopWorkBuffer> | null;
}

const TRIM_MIN_DB = -12;
const TRIM_MAX_DB = 18;

/** Stages 1-6: fused conditioning pass, with periodic warm-up for loops. */
export const conditionMaster = (
  pcm: Float64Array,
  policy: MasterSpec,
  channels: 1 | 2,
  rate: number,
  loop = false,
): ConditionedPcm => {
  const frames = pcm.length / channels;
  const padded = loop && frames > 0 ? buildLoopWorkBuffer(pcm, channels, rate) : null;
  const work = padded ? padded.work : new Float64Array(pcm);
  const st = initConditioner(policy, rate);
  if (channels === 1) runMonoConditioning(work, st);
  else runStereoConditioning(work, st);
  return { work, padded };
};

const energyMeanLufs = (values: readonly number[]): number => {
  let energy = 0;
  let count = 0;
  for (const lufs of values) {
    if (!Number.isFinite(lufs)) continue;
    energy += 10 ** (lufs / 10);
    count += 1;
  }
  return count === 0 ? Number.NaN : 10 * Math.log10(energy / count);
};

const checkTrim = (trimDb: number, target: number, scope: string): void => {
  if (trimDb < TRIM_MIN_DB || trimDb > TRIM_MAX_DB)
    fail(
      scope,
      `loudness trim ${trimDb.toFixed(1)} dB to reach ${target} LUFS is outside ${TRIM_MIN_DB}..+${TRIM_MAX_DB} dB`,
      trimDb > 0
        ? 'Raise voice levels or lower `target`.'
        : 'Lower voice levels or raise `target`.',
    );
};

/** Stage 7: trim (plus `gain` when there is no target) and the true-peak limiter, optionally reusing scratch. */
const finishMaster = (
  conditioned: ConditionedPcm,
  policy: MasterSpec,
  channels: 1 | 2,
  rate: number,
  trimDb: number,
  targetBuf?: Float64Array,
): Float64Array => {
  const { padded } = conditioned;
  const work = targetBuf
    ? (() => {
        const view = targetBuf.subarray(0, conditioned.work.length);
        view.set(conditioned.work);
        return view;
      })()
    : conditioned.work;
  const outputDb = policy.targetLufs !== undefined ? trimDb : policy.gainDb + trimDb;
  applyOutputAndLimiter(work, policy, channels, rate, outputDb);
  if (!padded) return work;
  const cycle = work.subarray(
    padded.warmFrames * channels,
    (padded.warmFrames + padded.frames) * channels,
  );
  return targetBuf ? cycle : cycle.slice();
};

/** Delivered loudness may miss `target` by at most this much. */
const TARGET_TOLERANCE_LU = 1;
const TRIM_PASSES = 6;
const TRIM_SETTLED_LU = 0.1;

const failTargetMiss = (scope: string, measured: number, target: number, miss: number): never =>
  fail(
    scope,
    `delivered loudness ${measured.toFixed(1)} LUFS misses target ${target} LUFS by ${Math.abs(miss).toFixed(1)} LU`,
    'Lower `target` or reduce transient peaks.',
  );

const solveTrim = (
  target: number,
  scope: string,
  measureAtTrim: (trimDb: number) => number,
): number => {
  let trimDb = 0;
  let previous: { readonly trimDb: number; readonly measured: number } | null = null;
  for (let pass = 0; ; pass += 1) {
    const measured = measureAtTrim(trimDb);
    const miss = target - measured;
    if (!Number.isFinite(miss))
      fail(scope, `delivered signal has no measurable loudness for target ${target} LUFS`);
    if (Math.abs(miss) <= TRIM_SETTLED_LU) return trimDb;
    // The limiter flattens the response to trim. Use a bounded secant slope after the first pass.
    if (!previous) checkTrim(miss, target, scope);
    const slope = previous
      ? Math.min(1, Math.max(0.15, (measured - previous.measured) / (trimDb - previous.trimDb)))
      : 1;
    const nextTrim = Math.max(TRIM_MIN_DB, Math.min(TRIM_MAX_DB, trimDb + miss / slope));
    if (pass === TRIM_PASSES - 1 || nextTrim === trimDb) {
      if (Math.abs(miss) <= TARGET_TOLERANCE_LU) return trimDb;
      failTargetMiss(scope, measured, target, miss);
    }
    previous = { trimDb, measured };
    trimDb = nextTrim;
  }
};

interface DeliveryOptions {
  readonly scope?: string;
  /** Applies delivery processing in place to every trial and the final output. */
  readonly finalize?: (pcm: Float64Array) => void;
}

/** One trim moves the energy mean of the delivered variants onto `targetLufs`. */
export const masterVariants = (
  conditioned: readonly ConditionedPcm[],
  policy: MasterSpec,
  channels: 1 | 2,
  rate: number,
  { scope = 'recipe.output.targetLufs', finalize }: DeliveryOptions = {},
): Float64Array[] => {
  const finish = (c: ConditionedPcm, trimDb: number, scratch?: Float64Array): Float64Array => {
    const pcm = finishMaster(c, policy, channels, rate, trimDb, scratch);
    finalize?.(pcm);
    return pcm;
  };
  const finishAll = (trimDb: number): Float64Array[] => conditioned.map((c) => finish(c, trimDb));
  const target = policy.targetLufs;
  if (target === undefined) return finishAll(0);

  const maxLen = conditioned.reduce((m, c) => Math.max(m, c.work.length), 0);
  const scratch = new Float64Array(maxLen);
  const trimDb = solveTrim(target, scope, (trimDb) =>
    energyMeanLufs(conditioned.map((c) => measureLufs(finish(c, trimDb, scratch), channels, rate))),
  );
  return finishAll(trimDb);
};

/**
 * Levels a pre-conditioned PCM buffer to `policy.targetLufs` (re-measured after the limiter),
 * failing on `scope` if the trim or residual error exceeds bounds.
 */
export const levelToTarget = (
  work: Float64Array,
  policy: MasterSpec,
  channels: 1 | 2,
  rate: number,
  scope: string,
  from = 0,
  to = work.length / channels,
): { readonly pcm: Float64Array } => {
  const sliced =
    from === 0 && to === work.length / channels ? work : work.slice(from * channels, to * channels);
  return {
    pcm: masterVariants([{ work: sliced, padded: null }], policy, channels, rate, { scope })[0]!,
  };
};

/** 7-stage deterministic mastering bus for a single signal (its own loudness trim). */
export const applyMasterBus = (
  pcm: Float64Array,
  policy: MasterSpec,
  channels: 1 | 2,
  rate: number,
  loop = false,
): Float64Array =>
  masterVariants([conditionMaster(pcm, policy, channels, rate, loop)], policy, channels, rate)[0]!;

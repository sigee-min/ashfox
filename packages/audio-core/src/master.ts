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
  /** Gated BS.1770 loudness of the conditioned signal; NaN without a target. */
  readonly lufs: number;
}

const TRIM_MIN_DB = -12;
const TRIM_MAX_DB = 18;

/** Stages 1-6: fused conditioning pass plus the pre-trim loudness measurement. */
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
  if (policy.targetLufs === undefined) return { work, padded, lufs: Number.NaN };
  const from = padded ? padded.warmFrames : 0;
  const to = padded ? padded.warmFrames + padded.frames : work.length / channels;
  return { work, padded, lufs: measureLufs(work, channels, rate, from, to) };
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

const checkTrim = (trimDb: number, target: number): number => {
  if (trimDb < TRIM_MIN_DB || trimDb > TRIM_MAX_DB)
    fail(
      'recipe.output.targetLufs',
      `loudness trim ${trimDb.toFixed(1)} dB to reach ${target} LUFS is outside ${TRIM_MIN_DB}..+${TRIM_MAX_DB} dB`,
      trimDb > 0
        ? 'Raise voice levels or lower `target`.'
        : 'Lower voice levels or raise `target`.',
    );
  return trimDb;
};

/** Stage 7: trim (plus `gain` when there is no target) and the true-peak limiter, on a copy. */
const finishMaster = (
  conditioned: ConditionedPcm,
  policy: MasterSpec,
  channels: 1 | 2,
  rate: number,
  trimDb: number,
): Float64Array => {
  const { padded } = conditioned;
  const work = new Float64Array(conditioned.work);
  const outputDb = policy.targetLufs !== undefined ? trimDb : policy.gainDb + trimDb;
  applyOutputAndLimiter(work, policy, channels, rate, outputDb);
  return padded
    ? work.slice(padded.warmFrames * channels, (padded.warmFrames + padded.frames) * channels)
    : work;
};

/** Output loudness may miss `target` by at most this much after the limiter. */
const TARGET_TOLERANCE_LU = 1;
const TRIM_PASSES = 6;
const TRIM_SETTLED_LU = 0.1;

/**
 * Stage 7 for a whole variant set, with `target` as the one loudness authority.
 * One shared trim moves the energy mean of the variants onto `targetLufs`, so
 * authored level differences between round-robin variants (`vary_gain`)
 * survive. The limiter output is re-measured and the trim corrected; a set
 * that still misses `target` by more than 1 LU, or needs a trim beyond
 * -12..+18 dB, fails instead of shipping at the wrong loudness.
 */
export const masterVariants = (
  conditioned: readonly ConditionedPcm[],
  policy: MasterSpec,
  channels: 1 | 2,
  rate: number,
  scope = 'recipe.output.targetLufs',
): Float64Array[] => {
  const target = policy.targetLufs;
  const finish = (trimDb: number): Float64Array[] =>
    conditioned.map((c) => finishMaster(c, policy, channels, rate, trimDb));
  const start = energyMeanLufs(conditioned.map((c) => c.lufs));
  if (target === undefined || !Number.isFinite(start)) return finish(0);
  let trimDb = checkTrim(target - start, target);
  let outputs = finish(trimDb);
  let previous: { readonly trimDb: number; readonly measured: number } | null = null;
  for (let pass = 0; ; pass += 1) {
    const measured = energyMeanLufs(outputs.map((pcm) => measureLufs(pcm, channels, rate)));
    const miss = target - measured;
    if (!Number.isFinite(miss) || Math.abs(miss) <= TRIM_SETTLED_LU) return outputs;
    if (pass === TRIM_PASSES - 1) {
      if (Math.abs(miss) <= TARGET_TOLERANCE_LU) return outputs;
      fail(
        scope,
        `mastered loudness ${measured.toFixed(1)} LUFS misses target ${target} LUFS by ${Math.abs(miss).toFixed(1)} LU after the limiter`,
        'Lower `target` or reduce transient peaks.',
      );
    }
    // Secant step: the limiter flattens the loudness response to trim.
    const slope = previous
      ? Math.min(1, Math.max(0.15, (measured - previous.measured) / (trimDb - previous.trimDb)))
      : 1;
    previous = { trimDb, measured };
    trimDb = checkTrim(trimDb + miss / slope, target);
    outputs = finish(trimDb);
  }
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
  const lufs = measureLufs(work, channels, rate, from, to);
  const sliced =
    from === 0 && to === work.length / channels ? work : work.slice(from * channels, to * channels);
  return {
    pcm: masterVariants([{ work: sliced, padded: null, lufs }], policy, channels, rate, scope)[0]!,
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

import type { MasterSpec } from './contract';
import { clamp } from './dsp';
import { initConditioner, runMonoConditioning, runStereoConditioning } from './masterCondition';
import { measureLufs } from './loudness';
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

/** Final loudness must land within this many LU of a declared `target`. */
const LOUDNESS_TOLERANCE_LU = 1;
const TRIM_MIN_DB = -12;
const TRIM_MAX_DB = 18;
const TRIM_PASSES = 8;

interface MasteredPcm {
  readonly pcm: Float64Array;
  /** Gated BS.1770 loudness of the delivered PCM (post-limiter); NaN without a target. */
  readonly lufs: number;
  /** True when the loudness trim hit its range limit. */
  readonly trimClamped: boolean;
}

/**
 * Secant search for the trim that puts the post-limiter loudness on `target`.
 * The limiter makes loudness grow slower than gain, so each step divides the
 * remaining error by the observed slope. `render` applies output gain plus
 * `trimDb` and the limiter to a fresh copy in place and returns its loudness.
 */
const trimToTarget = (
  work: Float64Array,
  target: number,
  preLufs: number,
  render: (out: Float64Array, trimDb: number) => number,
): MasteredPcm => {
  const wanted0 = target - preLufs;
  let trimDb = clamp(wanted0, TRIM_MIN_DB, TRIM_MAX_DB);
  let trimClamped = trimDb !== wanted0;
  let slope = 1;
  let prev: { readonly trimDb: number; readonly lufs: number } | null = null;
  let out = work;
  let lufs = preLufs;
  for (let pass = 0; pass < TRIM_PASSES; pass += 1) {
    out = new Float64Array(work);
    lufs = render(out, trimDb);
    if (Math.abs(target - lufs) <= LOUDNESS_TOLERANCE_LU / 4) break;
    if (prev && trimDb !== prev.trimDb) {
      slope = clamp((lufs - prev.lufs) / (trimDb - prev.trimDb), 0.1, 1);
    }
    const wanted = trimDb + (target - lufs) / slope;
    const next = clamp(wanted, TRIM_MIN_DB, TRIM_MAX_DB);
    trimClamped = next !== wanted;
    if (next === trimDb) break;
    prev = { trimDb, lufs };
    trimDb = next;
  }
  return { pcm: out, lufs, trimClamped };
};

/**
 * Apply output gain, the optional true-peak limiter and, with a target, the
 * loudness trim to already-conditioned `work`, measuring frames `[from, to)`.
 * This is the single loudness authority: every delivered PCM that claims a
 * target passes through here, and a result outside `LOUDNESS_TOLERANCE_LU`
 * fails with `path` instead of drifting silently.
 */
export const levelToTarget = (
  work: Float64Array,
  policy: MasterSpec,
  channels: 1 | 2,
  rate: number,
  path: string,
  from = 0,
  to = work.length / channels,
): MasteredPcm => {
  const target = policy.targetLufs;
  if (target === undefined) {
    applyOutputAndLimiter(work, policy, channels, rate, policy.gainDb);
    return { pcm: work, lufs: Number.NaN, trimClamped: false };
  }
  const lufs0 = measureLufs(work, channels, rate, from, to);
  const render = (out: Float64Array, trimDb: number): number => {
    applyOutputAndLimiter(out, policy, channels, rate, policy.gainDb + trimDb);
    return measureLufs(out, channels, rate, from, to);
  };
  const leveled = Number.isFinite(lufs0)
    ? trimToTarget(work, target, lufs0, render)
    : { pcm: work, lufs: render(work, 0), trimClamped: false };
  const { lufs, trimClamped } = leveled;
  if (!(Math.abs(lufs - target) <= LOUDNESS_TOLERANCE_LU)) {
    fail(
      path,
      `delivered loudness ${lufs.toFixed(1)} LUFS misses target ${target} LUFS by more than ${LOUDNESS_TOLERANCE_LU} LU${trimClamped ? ' (loudness trim reached its -12..+18 dB limit)' : ''}`,
      lufs < target
        ? 'Lower `target`, raise `peak`, or reduce limiting; the limiter cannot reach this loudness.'
        : 'Raise `target` or add level to the voices.',
    );
  }
  return leveled;
};

/**
 * 7-stage deterministic mastering bus: fused conditioning pass, LUFS trim, and
 * fast-path true-peak limiter. The trim is iterated against the measured
 * post-limiter loudness so the delivered PCM, not the pre-limiter signal,
 * meets `targetLufs`; a miss fails through `levelToTarget`.
 */
export const masterPcm = (
  pcm: Float64Array,
  policy: MasterSpec,
  channels: 1 | 2,
  rate: number,
  loop = false,
): MasteredPcm => {
  const frames = pcm.length / channels;
  const padded = loop && frames > 0 ? buildLoopWorkBuffer(pcm, channels, rate) : null;
  const work = padded ? padded.work : new Float64Array(pcm);
  const st = initConditioner(policy, rate);
  if (channels === 1) runMonoConditioning(work, st);
  else runStereoConditioning(work, st);
  const from = padded ? padded.warmFrames : 0;
  const to = padded ? padded.warmFrames + padded.frames : work.length / channels;
  const leveled = levelToTarget(work, policy, channels, rate, 'recipe.output.targetLufs', from, to);
  if (!padded) return leveled;
  return { ...leveled, pcm: leveled.pcm.slice(from * channels, to * channels) };
};

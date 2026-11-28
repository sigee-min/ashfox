import type { MasterSpec } from './contract';
import { clamp } from './dsp';
import { initConditioner, runMonoConditioning, runStereoConditioning } from './masterCondition';
import { applyOutputAndLimiter, measurePowerLufs } from './masterLimiter';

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

/** 7-stage deterministic mastering bus: fused conditioning pass, LUFS trim, and fast-path true-peak limiter. */
export const applyMasterBus = (
  pcm: Float64Array,
  policy: MasterSpec,
  channels: 1 | 2,
  rate: number,
  loop = false,
): Float64Array => {
  const frames = pcm.length / channels;
  const padded = loop && frames > 0 ? buildLoopWorkBuffer(pcm, channels, rate) : null;
  const work = padded ? padded.work : new Float64Array(pcm);
  const st = initConditioner(policy, rate);
  const power = policy.targetLufs !== undefined ? new Float64Array(work.length / channels) : null;
  if (channels === 1) {
    runMonoConditioning(work, st, power);
  } else {
    runStereoConditioning(work, st, power);
  }
  let trimDb = 0;
  if (power && policy.targetLufs !== undefined) {
    const core = padded
      ? power.subarray(padded.warmFrames, padded.warmFrames + padded.frames)
      : power;
    const lufs = measurePowerLufs(core, rate);
    if (Number.isFinite(lufs)) trimDb = clamp(policy.targetLufs - lufs, -12, 18);
  }
  applyOutputAndLimiter(work, policy, channels, rate, policy.gainDb + trimDb);
  return padded
    ? work.slice(padded.warmFrames * channels, (padded.warmFrames + padded.frames) * channels)
    : work;
};

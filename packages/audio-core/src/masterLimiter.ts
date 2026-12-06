import { clamp } from '@ashfox/internal-contracts';
import type { MasterSpec } from './contract';

const buildSincPhase = (frac: number): Float64Array => {
  const kernel = new Float64Array(12);
  let sum = 0;
  for (let t = 0; t < 12; t += 1) {
    const m = t - 5;
    const x = m - frac;
    const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
    const u = (t + 0.5) / 12;
    const blackman = 0.42 - 0.5 * Math.cos(2 * Math.PI * u) + 0.08 * Math.cos(4 * Math.PI * u);
    const w = sinc * blackman;
    kernel[t] = w;
    sum += w;
  }
  for (let t = 0; t < 12; t += 1) kernel[t] = kernel[t]! / sum;
  return kernel;
};

const TRUE_PEAK_PHASES: readonly Float64Array[] = [
  buildSincPhase(0.25),
  buildSincPhase(0.5),
  buildSincPhase(0.75),
];

const channelTruePeak = (
  buf: Float64Array,
  channels: 1 | 2,
  frames: number,
  frameIdx: number,
  ch: number,
  fastThresh: number,
): number => {
  const peak0 = Math.abs(buf[frameIdx * channels + ch]!);
  const next = frameIdx + 1 < frames ? Math.abs(buf[(frameIdx + 1) * channels + ch]!) : 0;
  if (peak0 <= fastThresh && next <= fastThresh) return peak0;
  let peak = peak0;
  for (const kernel of TRUE_PEAK_PHASES) {
    let sum = 0;
    for (let t = 0; t < 12; t += 1) {
      const idx = clamp(frameIdx + t - 5, 0, frames - 1);
      sum += buf[idx * channels + ch]! * kernel[t]!;
    }
    const mag = Math.abs(sum);
    if (mag > peak) peak = mag;
  }
  return peak;
};

const computeLimiterGain = (
  buf: Float64Array,
  channels: 1 | 2,
  rate: number,
  safeCeiling: number,
): Float64Array => {
  const frames = buf.length / channels;
  const lookahead = Math.max(1, Math.round(0.003 * rate));
  const slope = 1 / lookahead;
  const fastThresh = safeCeiling * 0.65;
  const gBack = new Float64Array(frames);
  let future = 1;
  for (let i = frames - 1; i >= 0; i -= 1) {
    const l = channelTruePeak(buf, channels, frames, i, 0, fastThresh);
    const r = channels === 2 ? channelTruePeak(buf, channels, frames, i, 1, fastThresh) : l;
    const peak = Math.max(l, r);
    const req = peak > safeCeiling ? safeCeiling / peak : 1;
    future = Math.min(req, future + slope);
    gBack[i] = future;
  }
  const relCoeff = Math.exp(-1 / (0.065 * rate));
  let env = 1;
  for (let i = 0; i < frames; i += 1) {
    const released = 1 - relCoeff * (1 - env);
    env = Math.min(gBack[i]!, released);
    gBack[i] = env;
  }
  return gBack;
};

/** Apply output gain and optional 4x oversampled true-peak lookahead limiter in-place. */
export const applyOutputAndLimiter = (
  buf: Float64Array,
  policy: MasterSpec,
  channels: 1 | 2,
  rate: number,
  totalGainDb: number,
): void => {
  const linearGain = 10 ** (totalGainDb / 20);
  let maxAbs = 0;
  for (let i = 0; i < buf.length; i += 1) {
    const v = buf[i]! * linearGain;
    buf[i] = v;
    const av = Math.abs(v);
    if (av > maxAbs) maxAbs = av;
  }
  if (policy.limit !== true) return;
  const safeCeiling = 10 ** (policy.peakDb / 20) * 0.992;
  if (maxAbs <= safeCeiling * 0.65) return;
  const env = computeLimiterGain(buf, channels, rate, safeCeiling);
  const frames = buf.length / channels;
  for (let i = 0; i < frames; i += 1) {
    const g = env[i]!;
    buf[i * channels] = clamp(buf[i * channels]! * g, -safeCeiling, safeCeiling);
    if (channels === 2) {
      buf[i * 2 + 1] = clamp(buf[i * 2 + 1]! * g, -safeCeiling, safeCeiling);
    }
  }
};

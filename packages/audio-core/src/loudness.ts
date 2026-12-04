import { stepBiquad, type BiquadCoeffs } from './dsp';

/**
 * The single ITU-R BS.1770 loudness authority. Master normalization and the
 * quality audit both measure through `measureLufs`, so a declared target and
 * the audited loudness can never disagree by construction.
 */
/** BS.1770 K-weighting pre-filter (high shelf + RLB high-pass) for `rate`. */
const kWeightStages = (rate: number): readonly [BiquadCoeffs, BiquadCoeffs] => {
  const kShelf = Math.tan((Math.PI * 1681.974450955533) / rate);
  const vh = 10 ** (3.999843853973347 / 20);
  const vb = vh ** 0.4996667741545416;
  const qShelf = 0.7071752369554196;
  const a0S = 1 + kShelf / qShelf + kShelf * kShelf;
  const shelf: BiquadCoeffs = {
    b0: (vh + (vb * kShelf) / qShelf + kShelf * kShelf) / a0S,
    b1: (2 * (kShelf * kShelf - vh)) / a0S,
    b2: (vh - (vb * kShelf) / qShelf + kShelf * kShelf) / a0S,
    a1: (2 * (kShelf * kShelf - 1)) / a0S,
    a2: (1 - kShelf / qShelf + kShelf * kShelf) / a0S,
  };
  const kRlb = Math.tan((Math.PI * 38.13547087602444) / rate);
  const qRlb = 0.5003270373238773;
  const a0R = 1 + kRlb / qRlb + kRlb * kRlb;
  const rlb: BiquadCoeffs = {
    b0: 1 / a0R,
    b1: -2 / a0R,
    b2: 1 / a0R,
    a1: (2 * (kRlb * kRlb - 1)) / a0R,
    a2: (1 - kRlb / qRlb + kRlb * kRlb) / a0R,
  };
  return [shelf, rlb];
};

const collectAbsBlocks = (power: Float64Array, blockLen: number, hop: number): number[] => {
  const absGate = 10 ** ((-70 + 0.691) / 10);
  const blocks: number[] = [];
  for (let start = 0; start + blockLen <= power.length; start += hop) {
    let sum = 0;
    for (let j = 0; j < blockLen; j += 1) sum += power[start + j]!;
    const ms = sum / blockLen;
    if (ms > absGate) blocks.push(ms);
  }
  return blocks;
};

const gatedMeanSquare = (blocks: readonly number[]): number => {
  let absMean = 0;
  for (let i = 0; i < blocks.length; i += 1) absMean += blocks[i]!;
  absMean /= blocks.length;
  const relGate = absMean * 0.1;
  let gatedSum = 0;
  let gatedCount = 0;
  for (let i = 0; i < blocks.length; i += 1) {
    if (blocks[i]! <= relGate) continue;
    gatedSum += blocks[i]!;
    gatedCount += 1;
  }
  return gatedCount > 0 ? gatedSum / gatedCount : absMean;
};

/** Gated loudness (LUFS) from per-frame K-weighted channel-summed power. */
const measurePowerLufs = (power: Float64Array, rate: number): number => {
  const blockLen = Math.max(1, Math.round(0.4 * rate));
  if (power.length < blockLen) {
    let total = 0;
    for (let i = 0; i < power.length; i += 1) total += power[i]!;
    const mean = total / Math.max(1, power.length);
    return mean > 1e-16 ? -0.691 + 10 * Math.log10(mean) : -Infinity;
  }
  const blocks = collectAbsBlocks(power, blockLen, Math.max(1, Math.round(0.1 * rate)));
  if (blocks.length === 0) return -Infinity;
  const finalMs = gatedMeanSquare(blocks);
  return finalMs > 1e-16 ? -0.691 + 10 * Math.log10(finalMs) : -Infinity;
};

/**
 * Integrated BS.1770 gated loudness of interleaved PCM. The K-weighting filters
 * run over the whole buffer (warm-up included) and gating covers frames
 * `[from, to)`, which lets loop masters measure only the delivered cycle.
 */
export const measureLufs = (
  pcm: Float64Array,
  channels: 1 | 2,
  rate: number,
  from = 0,
  to = pcm.length / channels,
): number => {
  const [shelf, rlb] = kWeightStages(rate);
  const frames = pcm.length / channels;
  const power = new Float64Array(frames);
  for (let ch = 0; ch < channels; ch += 1) {
    const s0 = new Float64Array(4);
    const s1 = new Float64Array(4);
    for (let i = 0; i < frames; i += 1) {
      const k = stepBiquad(s1, rlb, stepBiquad(s0, shelf, pcm[i * channels + ch]!));
      power[i] = power[i]! + k * k;
    }
  }
  return measurePowerLufs(power.subarray(from, to), rate);
};

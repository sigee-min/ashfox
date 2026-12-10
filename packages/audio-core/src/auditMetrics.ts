import type { SoundProduct } from './contract';
import { measureLufs } from './loudness';
import {
  computeSpectrumFrame,
  FFT_SIZE,
  HOP_SIZE,
  summarizeSpectra,
  type BandEnergies,
} from './auditSpectrum';

export interface SoundMetrics {
  readonly peakDb: number;
  readonly rmsDb: number;
  readonly lufs: number;
  readonly crestDb: number;
  readonly onsetPunchDb: number;
  readonly stereoCorrelation: number;
  readonly stereoIacc: number;
  readonly stereoSideRatio: number;
  readonly loopPeriodicity: number;
  readonly leadingSilenceRatio: number;
  readonly trailingSilenceRatio: number;
  readonly onsetSeconds: number;
  readonly attackSeconds: number;
  readonly activeRatio: number;
  readonly bands: BandEnergies;
  readonly harshnessRatio: number;
  readonly highRatio: number;
  readonly ultraHighRatio: number;
  readonly presence3kRatio: number;
  readonly tonalScreech: number;
  readonly spectralCentroidHz: number;
  readonly spectralEntropy: number;
  readonly spectralFlux: number;
  readonly loopSeamJump: number;
  readonly variantDistinctness: number;
  readonly envelope: readonly number[];
}

type VariantMetrics = Omit<SoundMetrics, 'variantDistinctness'>;

export interface AnalyzedVariant {
  readonly product: SoundProduct;
  readonly metrics: VariantMetrics;
}

export interface SoundAnalysis extends SoundMetrics {
  readonly products: readonly SoundProduct[];
  readonly mono: Float64Array;
  readonly spectrogram: readonly Float64Array[];
  readonly variants: readonly AnalyzedVariant[];
}

const readPcmSample = (view: DataView, index: number): number =>
  view.getInt16(44 + index * 2, true) / 32767;

const decodeInterleavedStereo = (wav: Uint8Array) => {
  const frames = Math.floor((wav.length - 44) / 4);
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const left = new Float64Array(frames);
  const right = new Float64Array(frames);
  const mono = new Float64Array(frames);
  for (let i = 0; i < frames; i += 1) {
    const l = readPcmSample(view, i * 2);
    const r = readPcmSample(view, i * 2 + 1);
    left[i] = l;
    right[i] = r;
    mono[i] = (l + r) * 0.5;
  }
  return { left, right, mono };
};

export const decodeWavMono = (wav: Uint8Array, channels: 1 | 2): Float64Array => {
  if (channels === 2) return decodeInterleavedStereo(wav).mono;
  const frames = Math.floor((wav.length - 44) / 2);
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const mono = new Float64Array(frames);
  for (let i = 0; i < frames; i += 1) mono[i] = readPcmSample(view, i);
  return mono;
};

const decodeWavStereo = (wav: Uint8Array, channels: 1 | 2) => {
  if (channels === 2) return decodeInterleavedStereo(wav);
  const mono = decodeWavMono(wav, channels);
  return { left: mono, right: mono, mono };
};

const computeStereoMetrics = (
  left: Float64Array,
  right: Float64Array,
  channels: 1 | 2,
): {
  readonly stereoCorrelation: number;
  readonly stereoIacc: number;
  readonly stereoSideRatio: number;
} => {
  if (channels === 1) return { stereoCorrelation: 1, stereoIacc: 1, stereoSideRatio: 0 };
  let sumLR = 0,
    sumL2 = 0,
    sumR2 = 0,
    midSq = 0,
    sideSq = 0;
  for (let i = 0; i < left.length; i += 1) {
    const l = left[i]!,
      r = right[i]!;
    sumLR += l * r;
    sumL2 += l * l;
    sumR2 += r * r;
    const mid = 0.5 * (l + r),
      side = 0.5 * (l - r);
    midSq += mid * mid;
    sideSq += side * side;
  }
  const denom = Math.sqrt(sumL2 * sumR2);
  const stereoCorrelation = denom <= 1e-18 ? 1 : Math.max(-1, Math.min(1, sumLR / denom));
  const totalMs = midSq + sideSq;
  const stereoSideRatio = totalMs <= 1e-18 ? 0 : sideSq / totalMs;
  if (denom <= 1e-18 || left.length < 64) {
    return { stereoCorrelation, stereoIacc: 1, stereoSideRatio };
  }
  let maxIacc = Math.abs(stereoCorrelation);
  for (let lag = -24; lag <= 24; lag += 4) {
    if (lag === 0) continue;
    let c = 0,
      eL = 0,
      eR = 0;
    const start = Math.max(0, -lag),
      end = Math.min(left.length, left.length - lag);
    for (let i = start; i < end; i += 4) {
      const l = left[i]!,
        r = right[i + lag]!;
      c += l * r;
      eL += l * l;
      eR += r * r;
    }
    const d = Math.sqrt(eL * eR);
    if (d > 1e-18) maxIacc = Math.max(maxIacc, Math.abs(c) / d);
  }
  return { stereoCorrelation, stereoIacc: Math.min(1, maxIacc), stereoSideRatio };
};

const computeLoopPeriodicity = (envelope: readonly number[], isLoop: boolean): number => {
  const n = envelope.length;
  if (!isLoop || n < 80) return 0;
  let sum = 0;
  for (let i = 0; i < n; i += 1) sum += envelope[i]!;
  const mean = sum / n;
  if (mean <= 1e-6) return 0;
  let varSum = 0;
  for (let i = 0; i < n; i += 1) {
    const d = envelope[i]! - mean;
    varSum += d * d;
  }
  if (varSum / (n * mean * mean) < 0.01) return 0;
  const maxLag = Math.min(Math.floor(n / 2), 500);
  let best = 0;
  for (let lag = 30; lag <= maxLag; lag += 2) {
    let num = 0,
      e1 = 0,
      e2 = 0;
    for (let i = 0; i < n - lag; i += 1) {
      const a = envelope[i]! - mean,
        b = envelope[i + lag]! - mean;
      num += a * b;
      e1 += a * a;
      e2 += b * b;
    }
    const d = Math.sqrt(e1 * e2);
    if (d > 1e-12) best = Math.max(best, num / d);
  }
  return Math.max(0, Math.min(1, best));
};

const computeLufs = (left: Float64Array, right: Float64Array, channels: 1 | 2, rate: number) => {
  if (channels === 1) return measureLufs(left, 1, rate);
  const pcm = new Float64Array(left.length * 2);
  for (let i = 0; i < left.length; i += 1) {
    pcm[i * 2] = left[i]!;
    pcm[i * 2 + 1] = right[i]!;
  }
  return measureLufs(pcm, 2, rate);
};

const measureOnsetAttack = (
  mono: Float64Array,
  firstActive: number,
  lastActive: number,
  peak: number,
  rate: number,
): number => {
  const highThresh = peak * 0.5;
  let crossing = firstActive;
  while (crossing < lastActive && Math.abs(mono[crossing]!) < highThresh) crossing += 1;
  const searchEnd = Math.min(lastActive, crossing + Math.round(rate * 0.06));
  let peakIdx = firstActive,
    peakAbs = 0;
  for (let i = firstActive; i <= searchEnd; i += 1) {
    if (Math.abs(mono[i]!) > peakAbs) {
      peakAbs = Math.abs(mono[i]!);
      peakIdx = i;
    }
  }
  let rise10 = firstActive;
  while (rise10 < peakIdx && Math.abs(mono[rise10]!) < peakAbs * 0.1) rise10 += 1;
  return Math.max(0, peakIdx - rise10) / rate;
};

const computeOnsetPunchDb = (mono: Float64Array, firstActive: number, rate: number): number => {
  const peakEnd = Math.min(mono.length, firstActive + Math.round(rate * 0.04));
  const rmsEnd = Math.min(mono.length, firstActive + Math.round(rate * 0.08));
  let onsetPeak = 0;
  for (let i = firstActive; i < peakEnd; i += 1)
    onsetPeak = Math.max(onsetPeak, Math.abs(mono[i]!));
  let sumSq = 0;
  for (let i = firstActive; i < rmsEnd; i += 1) sumSq += mono[i]! * mono[i]!;
  const earlyRms = Math.sqrt(sumSq / Math.max(1, rmsEnd - firstActive));
  return Math.max(0, 20 * Math.log10(Math.max(1e-8, onsetPeak) / Math.max(1e-8, earlyRms)));
};

const computeEnvelopeStats = (
  left: Float64Array,
  right: Float64Array,
  mono: Float64Array,
  peak: number,
  rate: number,
) => {
  const win = 240;
  const count = Math.max(1, Math.floor(mono.length / win));
  const envelope: number[] = [];
  for (let b = 0; b < count; b += 1) {
    let sum = 0;
    const start = b * win,
      end = Math.min(mono.length, start + win);
    for (let i = start; i < end; i += 1) sum += mono[i]! * mono[i]!;
    envelope.push(Math.sqrt(sum / Math.max(1, end - start)));
  }
  const thresh = Math.max(1e-4, peak * 0.02);
  let firstActive = 0,
    lastActive = mono.length - 1;
  while (
    firstActive < mono.length &&
    Math.max(Math.abs(left[firstActive]!), Math.abs(right[firstActive]!)) < thresh
  ) {
    firstActive += 1;
  }
  while (
    lastActive > firstActive &&
    Math.max(Math.abs(left[lastActive]!), Math.abs(right[lastActive]!)) < thresh
  ) {
    lastActive -= 1;
  }
  return {
    envelope,
    leadingSilenceRatio: firstActive / Math.max(1, mono.length),
    trailingSilenceRatio: (mono.length - 1 - lastActive) / Math.max(1, mono.length),
    onsetSeconds: firstActive / rate,
    activeRatio: Math.max(0, lastActive - firstActive + 1) / Math.max(1, mono.length),
    attackSeconds: measureOnsetAttack(mono, firstActive, lastActive, peak, rate),
    onsetPunchDb: computeOnsetPunchDb(mono, firstActive, rate),
  };
};

const measureVariantDelta = (a: Float64Array, b: Float64Array): number => {
  const len = Math.min(a.length, b.length);
  let diffSq = 0,
    energy = 0;
  for (let i = 0; i < len; i += 1) {
    diffSq += (a[i]! - b[i]!) ** 2;
    energy += a[i]! * a[i]! + b[i]! * b[i]!;
  }
  return energy > 1e-12 ? Math.sqrt(diffSq / energy) : 0;
};

export const analyzeSingleProduct = (
  product: SoundProduct,
): VariantMetrics & {
  readonly mono: Float64Array;
  readonly spectrogram: readonly Float64Array[];
} => {
  const { left, right, mono } = decodeWavStereo(product.wav, product.channels);
  const env = computeEnvelopeStats(left, right, mono, product.peak, product.sample_rate);
  const frames: Float64Array[] = [];
  for (let start = 0; start + FFT_SIZE <= mono.length; start += HOP_SIZE) {
    frames.push(computeSpectrumFrame(mono, start));
  }
  if (frames.length === 0) frames.push(computeSpectrumFrame(mono, 0));
  const spec = summarizeSpectra(frames, product.sample_rate);
  const peakDb = 20 * Math.log10(Math.max(1e-8, product.peak));
  const rmsDb = 20 * Math.log10(Math.max(1e-8, product.rms));
  const stereo = computeStereoMetrics(left, right, product.channels);
  const loopPeriodicity = computeLoopPeriodicity(env.envelope, product.playback.kind === 'loop');
  return {
    peakDb,
    rmsDb,
    lufs: computeLufs(left, right, product.channels, product.sample_rate),
    crestDb: peakDb - rmsDb,
    ...stereo,
    loopPeriodicity,
    ...env,
    ...spec,
    loopSeamJump: product.rms > 1e-6 ? product.seamDelta / Math.max(0.15, product.peak) : 0,
    mono,
    spectrogram: frames,
  };
};

export const analyzeSoundProducts = (products: readonly SoundProduct[]): SoundAnalysis => {
  const primary = products[0]!;
  const { mono, spectrogram, ...primaryMetrics } = analyzeSingleProduct(primary);
  let sumDelta = 0;
  const variants = products.map((product, index): AnalyzedVariant => {
    if (index === 0) return { product, metrics: primaryMetrics };
    const {
      mono: variantMono,
      spectrogram: _spectrogram,
      ...metrics
    } = analyzeSingleProduct(product);
    sumDelta += measureVariantDelta(mono, variantMono);
    return { product, metrics };
  });
  return {
    ...primaryMetrics,
    spectrogram,
    variantDistinctness: variants.length < 2 ? 1 : sumDelta / (variants.length - 1),
    products,
    mono,
    variants,
  };
};

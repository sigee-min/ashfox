import { ramp } from '@ashfox/internal-contracts';

export const FFT_SIZE = 1024;
export const HOP_SIZE = 512;

export interface BandEnergies {
  readonly sub: number;
  readonly low: number;
  readonly lowMid: number;
  readonly highMid: number;
  readonly presence: number;
  readonly air: number;
}

interface SpectralSummary {
  readonly bands: BandEnergies;
  readonly harshnessRatio: number;
  readonly highRatio: number;
  readonly ultraHighRatio: number;
  readonly presence3kRatio: number;
  readonly tonalScreech: number;
  readonly spectralCentroidHz: number;
  readonly spectralFlatness: number;
  readonly spectralEntropy: number;
  readonly spectralFlux: number;
}

const HANN = Float64Array.from(
  { length: FFT_SIZE },
  (_, i) => 0.5 * (1 - Math.cos((2 * Math.PI * i) / (FFT_SIZE - 1))),
);

const bitReverse = (re: Float64Array, im: Float64Array): void => {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; (j & bit) !== 0; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j]!, re[i]!];
      [im[i], im[j]] = [im[j]!, im[i]!];
    }
  }
};

const fftInPlace = (re: Float64Array, im: Float64Array): void => {
  const n = re.length;
  bitReverse(re, im);
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const ang = (-2 * Math.PI) / len;
    const wRe = Math.cos(ang),
      wIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let curRe = 1,
        curIm = 0;
      for (let j = 0; j < half; j += 1) {
        const uRe = re[i + j]!,
          uIm = im[i + j]!;
        const vRe = re[i + j + half]! * curRe - im[i + j + half]! * curIm;
        const vIm = re[i + j + half]! * curIm + im[i + j + half]! * curRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
};

export const computeSpectrumFrame = (mono: Float64Array, start: number): Float64Array => {
  const re = new Float64Array(FFT_SIZE);
  const im = new Float64Array(FFT_SIZE);
  for (let i = 0; i < FFT_SIZE; i += 1) {
    re[i] = (mono[start + i] ?? 0) * HANN[i]!;
  }
  fftInPlace(re, im);
  const bins = FFT_SIZE / 2;
  const mag = new Float64Array(bins);
  for (let k = 0; k < bins; k += 1) mag[k] = Math.hypot(re[k]!, im[k]!) / (FFT_SIZE * 0.5);
  return mag;
};

const bandIndex = (hz: number): keyof BandEnergies | null => {
  if (hz < 20 || hz >= 16000) return null;
  if (hz < 80) return 'sub';
  if (hz < 250) return 'low';
  if (hz < 800) return 'lowMid';
  if (hz < 2500) return 'highMid';
  if (hz < 6000) return 'presence';
  return 'air';
};

const frameMagSum = (frame: Float64Array, bins: number): number => {
  let sum = 0;
  for (let k = 1; k < bins; k += 1) sum += frame[k]!;
  return sum;
};

const frameShapeDiff = (
  cur: Float64Array,
  prev: Float64Array,
  curSum: number,
  prevSum: number,
  bins: number,
): number => {
  let diff = 0;
  for (let k = 1; k < bins; k += 1) diff += Math.abs(cur[k]! / curSum - prev[k]! / prevSum);
  return Math.min(1, diff * 0.5);
};

// Geometric/arithmetic power ratio per frame, weighted by frame power.
// A moving narrow tone stays tonal even when it sweeps a wide band.
const spectralFlatness = (frames: readonly Float64Array[], rate: number): number => {
  const start = Math.ceil((40 * FFT_SIZE) / rate);
  const end = Math.ceil((16000 * FFT_SIZE) / rate);
  const width = end - start;
  let geometric = 0,
    power = 0;
  for (const frame of frames) {
    let logs = 0;
    for (let k = start; k < end; k += 1) {
      const p = frame[k]! ** 2;
      power += p;
      logs += Math.log(Math.max(1e-24, p));
    }
    geometric += width * Math.exp(logs / width);
  }
  return power > 0 ? Math.min(1, geometric / power) : 0;
};

const accumulateFlux = (
  frames: readonly Float64Array[],
  bins: number,
): { readonly meanPower: Float64Array; readonly fluxSum: number; readonly fluxCount: number } => {
  const meanPower = new Float64Array(bins);
  let fluxSum = 0,
    fluxCount = 0,
    prevSum = 0;
  for (let f = 0; f < frames.length; f += 1) {
    const cur = frames[f]!;
    for (let k = 1; k < bins; k += 1) meanPower[k] += cur[k]! * cur[k]!;
    const curSum = frameMagSum(cur, bins);
    if (f > 0 && curSum > 1e-5 && prevSum > 1e-5) {
      fluxSum += frameShapeDiff(cur, frames[f - 1]!, curSum, prevSum, bins);
      fluxCount += 1;
    }
    prevSum = curSum;
  }
  return { meanPower, fluxSum, fluxCount };
};

const accumulateBands = (
  meanPower: Float64Array,
  frameCount: number,
  bins: number,
  rate: number,
) => {
  const bands = { sub: 0, low: 0, lowMid: 0, highMid: 0, presence: 0, air: 0 };
  const logBins = new Float64Array(24);
  const logMin = Math.log(40),
    logRange = Math.log(16000) - logMin;
  let totalPower = 0,
    weightedHz = 0,
    harsh = 0,
    high = 0,
    ultraHigh = 0,
    presence3k = 0;
  for (let k = 1; k < bins; k += 1) {
    const p = meanPower[k]! / Math.max(1, frameCount);
    const hz = (k * rate) / FFT_SIZE;
    totalPower += p;
    weightedHz += p * hz;
    if (hz >= 2500 && hz < 5000) harsh += p;
    if (hz >= 3000) presence3k += p;
    if (hz >= 6000 && hz < 12000) high += p;
    else if (hz >= 12000) ultraHigh += p;
    const b = bandIndex(hz);
    if (b) bands[b] += p;
    if (hz >= 40 && hz < 16000) {
      logBins[Math.min(23, Math.floor(((Math.log(hz) - logMin) / logRange) * 24))] += p;
    }
  }
  return { bands, logBins, totalPower, weightedHz, harsh, high, ultraHigh, presence3k };
};

const localNeighborhoodMean = (meanPower: Float64Array, k: number, bins: number): number => {
  const lo = Math.max(1, k - 12);
  const hi = Math.min(bins - 1, k + 12);
  let sum = 0;
  let count = 0;
  for (let j = lo; j <= hi; j += 1) {
    if (Math.abs(j - k) <= 2) continue;
    sum += meanPower[j]!;
    count += 1;
  }
  return sum / Math.max(1, count);
};

const computeTonalScreech = (
  meanPower: Float64Array,
  frameCount: number,
  bins: number,
  rate: number,
  safeTotal: number,
): number => {
  const totalRaw = safeTotal * Math.max(1, frameCount);
  let worst = 0;
  for (let k = 3; k < bins - 3; k += 1) {
    if ((k * rate) / FFT_SIZE < 3000) continue;
    const share = (meanPower[k - 1]! + meanPower[k]! + meanPower[k + 1]!) / totalRaw;
    if (share < 0.012) continue;
    const loc = localNeighborhoodMean(meanPower, k, bins);
    const promDb = 10 * Math.log10(Math.max(1, meanPower[k]! / Math.max(1e-18, loc)));
    const score = ramp(promDb, 12, 21) * ramp(share, 0.01, 0.035);
    if (score > worst) worst = score;
  }
  return worst;
};

const computeSpectralEntropy = (logBins: Float64Array, safeTotal: number): number => {
  let entropy = 0;
  for (let li = 0; li < 24; li += 1) {
    const prob = logBins[li]! / safeTotal;
    if (prob > 1e-9) entropy -= prob * Math.log2(prob);
  }
  return Math.min(1, entropy / Math.log2(24));
};

export const summarizeSpectra = (
  frames: readonly Float64Array[],
  rate: number,
): SpectralSummary => {
  const bins = FFT_SIZE / 2;
  const { meanPower, fluxSum, fluxCount } = accumulateFlux(frames, bins);
  const { bands, logBins, totalPower, weightedHz, harsh, high, ultraHigh, presence3k } =
    accumulateBands(meanPower, frames.length, bins, rate);
  const safeTotal = Math.max(1e-18, totalPower);
  return {
    bands: {
      sub: bands.sub / safeTotal,
      low: bands.low / safeTotal,
      lowMid: bands.lowMid / safeTotal,
      highMid: bands.highMid / safeTotal,
      presence: bands.presence / safeTotal,
      air: bands.air / safeTotal,
    },
    harshnessRatio: harsh / safeTotal,
    highRatio: high / safeTotal,
    ultraHighRatio: ultraHigh / safeTotal,
    presence3kRatio: presence3k / safeTotal,
    tonalScreech: computeTonalScreech(meanPower, frames.length, bins, rate, safeTotal),
    spectralCentroidHz: weightedHz / safeTotal,
    spectralFlatness: spectralFlatness(frames, rate),
    spectralEntropy: computeSpectralEntropy(logBins, safeTotal),
    spectralFlux: fluxCount > 0 ? Math.min(1, fluxSum / fluxCount) : 0,
  };
};

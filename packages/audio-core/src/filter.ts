import type { SoundVoice } from './contract';
import { evaluate } from './curve';

type SvfKind = 'lowpass' | 'highpass' | 'bandpass' | 'notch';

const clampHz = (cutoffHz: number, maxHz: number): number =>
  Math.max(10, Math.min(maxHz, Number.isFinite(cutoffHz) ? cutoffHz : 1000));

const clampQ = (q: number): number => (Number.isFinite(q) ? q : 0.7071);

interface SvfCoeffs {
  lastHz: number;
  lastQ: number;
  k: number;
  a1: number;
  a2: number;
  a3: number;
}

const initSvfCoeffs = (): SvfCoeffs => ({
  lastHz: NaN,
  lastQ: NaN,
  k: 0,
  a1: 0,
  a2: 0,
  a3: 0,
});

const refreshSvfCoeffs = (
  c: SvfCoeffs,
  cutoffHz: number,
  q: number,
  rate: number,
  maxHz: number,
): void => {
  const hz = clampHz(cutoffHz, maxHz);
  const safeQ = clampQ(q);
  if (hz === c.lastHz && safeQ === c.lastQ) return;
  c.lastHz = hz;
  c.lastQ = safeQ;
  const g = Math.tan((Math.PI * hz) / rate);
  c.k = 1 / Math.max(0.5, safeQ);
  c.a1 = 1 / (1 + g * (g + c.k));
  c.a2 = g * c.a1;
  c.a3 = g * c.a2;
};

const stepSvfChannel = (
  state: Float64Array,
  offset: number,
  c: SvfCoeffs,
  kind: SvfKind,
  x: number,
): number => {
  const sample = Number.isFinite(x) ? x : 0;
  const ic1 = state[offset]!;
  const ic2 = state[offset + 1]!;
  const v3 = sample - ic2;
  const v1 = c.a1 * ic1 + c.a2 * v3;
  const v2 = ic2 + c.a2 * ic1 + c.a3 * v3;
  state[offset] = 2 * v1 - ic1;
  state[offset + 1] = 2 * v2 - ic2;
  if (kind === 'lowpass') return v2;
  if (kind === 'bandpass') return v1;
  if (kind === 'highpass') return sample - c.k * v1 - v2;
  return sample - c.k * v1;
};

/** Cytomic ZDF State-Variable Filter with 16-sample control-rate coefficient updates. */
export const createSvf = (kind: SvfKind, rate: number) => {
  const c = initSvfCoeffs();
  const state = new Float64Array(2);
  const maxHz = rate * 0.45;
  let hold = 0;
  return (x: number, cutoffHz: number, q = 0.7071): number => {
    if (hold === 0) refreshSvfCoeffs(c, cutoffHz, q, rate, maxHz);
    hold = (hold + 1) & 15;
    return stepSvfChannel(state, 0, c, kind, x);
  };
};

interface StereoSvfNode {
  readonly setCoeffs: (cutoffHz: number, q?: number) => void;
  readonly process: (lr: Float64Array) => void;
}

/** Shared-coefficient stereo Cytomic ZDF State-Variable Filter. */
const createStereoSvf = (kind: SvfKind, rate: number): StereoSvfNode => {
  const c = initSvfCoeffs();
  const state = new Float64Array(4);
  const maxHz = rate * 0.45;
  return {
    setCoeffs: (cutoffHz: number, q = 0.7071): void =>
      refreshSvfCoeffs(c, cutoffHz, q, rate, maxHz),
    process: (lr: Float64Array): void => {
      lr[0] = stepSvfChannel(state, 0, c, kind, lr[0]!);
      lr[1] = stepSvfChannel(state, 2, c, kind, lr[1]!);
    },
  };
};

interface StereoFilterBank {
  readonly hp: StereoSvfNode | null;
  readonly svf: StereoSvfNode | null;
  readonly lp: StereoSvfNode | null;
  readonly anyDynamic: boolean;
}

const isCurve = (c: unknown): boolean => typeof c === 'object' && c !== null;

const initStereoFilter = (
  kind: SvfKind,
  rate: number,
  cutoff: SoundVoice['highpass'],
  q: SoundVoice['highpass'] = 0.7071,
): StereoSvfNode | null => {
  if (cutoff === undefined) return null;
  const node = createStereoSvf(kind, rate);
  if (typeof cutoff === 'number' && typeof q === 'number') node.setCoeffs(cutoff, q);
  return node;
};

/** Create the per-voice stereo highpass, SVF, and lowpass filter bank. */
export const createStereoFilterBank = (voice: SoundVoice, rate: number): StereoFilterBank => ({
  hp: initStereoFilter('highpass', rate, voice.highpass),
  svf: voice.filter
    ? initStereoFilter(voice.filter.kind, rate, voice.filter.cutoff, voice.filter.q)
    : null,
  lp: initStereoFilter('lowpass', rate, voice.lowpass),
  anyDynamic:
    voice.drift?.target === 'cutoff' ||
    isCurve(voice.highpass) ||
    isCurve(voice.lowpass) ||
    isCurve(voice.filter?.cutoff) ||
    isCurve(voice.filter?.q),
});

/** Update coefficients for active filters in a stereo filter bank at normalized time `u`. */
export const updateFilterCoeffs = (
  voice: SoundVoice,
  u: number,
  cutoffScale: number,
  bank: StereoFilterBank,
): void => {
  if (bank.hp && voice.highpass !== undefined) {
    bank.hp.setCoeffs(evaluate(voice.highpass, u) * cutoffScale, 0.7071);
  }
  if (bank.svf && voice.filter) {
    const q = voice.filter.q !== undefined ? evaluate(voice.filter.q, u) : 0.7071;
    bank.svf.setCoeffs(evaluate(voice.filter.cutoff, u) * cutoffScale, q);
  }
  if (bank.lp && voice.lowpass !== undefined) {
    bank.lp.setCoeffs(evaluate(voice.lowpass, u) * cutoffScale, 0.7071);
  }
};

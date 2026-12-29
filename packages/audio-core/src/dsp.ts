import { clamp } from '@ashfox/internal-contracts';

export interface BiquadCoeffs {
  readonly b0: number;
  readonly b1: number;
  readonly b2: number;
  readonly a1: number;
  readonly a2: number;
}

export const TAU = Math.PI * 2;

interface DcBlockState {
  dcX: number;
  dcY: number;
}

/** Advance a first-order DC blocker `y[n] = x[n] - x[n-1] + pole * y[n-1]`. */
export const stepDcBlock = (st: DcBlockState, x: number, pole: number): number => {
  const y = x - st.dcX + pole * st.dcY;
  st.dcX = x;
  st.dcY = y;
  return y;
};

/** Linear fractional delay reader on a wrapping ring buffer. */
export const readLinearDelay = (
  buf: Float64Array,
  writeIdx: number,
  delaySamples: number,
): number => {
  const len = buf.length;
  const pos = writeIdx - delaySamples;
  const i0 = Math.floor(pos);
  const frac = pos - i0;
  const idx0 = ((i0 % len) + len) % len;
  return buf[idx0]! * (1 - frac) + buf[(idx0 + 1) % len]! * frac;
};

/** Advance one Direct-Form I biquad whose state at `offset` is `[x1, x2, y1, y2]`. */
export const stepBiquad = (s: Float64Array, c: BiquadCoeffs, x: number, offset = 0): number => {
  const y =
    c.b0 * x +
    c.b1 * s[offset]! +
    c.b2 * s[offset + 1]! -
    c.a1 * s[offset + 2]! -
    c.a2 * s[offset + 3]!;
  s[offset + 1] = s[offset]!;
  s[offset] = x;
  s[offset + 3] = s[offset + 2]!;
  s[offset + 2] = y;
  return y;
};

const OVERSAMPLE_FACTOR = 4;
const INTERPOLATION_QS = [0.541196100146197, 1.3065629648763766] as const;
const DECIMATION_QS = [0.5176380902050415, Math.SQRT1_2, 1.9318516525781366] as const;

export const createStereoBiquad = (c: BiquadCoeffs): ((lr: Float64Array) => void) => {
  const state = new Float64Array(8);
  return (lr) => {
    lr[0] = stepBiquad(state, c, lr[0]!, 0);
    lr[1] = stepBiquad(state, c, lr[1]!, 4);
  };
};

/** Compute lowpass, highpass, or bandpass RBJ biquad filter coefficients. */
export const rbjCoeffs = (
  kind: 'low' | 'high' | 'band',
  hz: number,
  q: number,
  rate: number,
): BiquadCoeffs => {
  const w0 = (TAU * clamp(hz, 20, rate * 0.45)) / rate;
  const cosW0 = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  const a1 = (-2 * cosW0) / a0;
  const a2 = (1 - alpha) / a0;
  if (kind === 'band') return { b0: alpha / a0, b1: 0, b2: -alpha / a0, a1, a2 };
  const b1 = kind === 'low' ? (1 - cosW0) / a0 : -(1 + cosW0) / a0;
  const b0 = kind === 'low' ? b1 * 0.5 : -b1 * 0.5;
  return { b0, b1, b2: b0, a1, a2 };
};

/** Compute peaking EQ biquad filter coefficients. */
export const peakCoeffs = (hz: number, db: number, q: number, rate: number): BiquadCoeffs => {
  const amp = 10 ** (db / 40);
  const w0 = (TAU * clamp(hz, 20, rate * 0.45)) / rate;
  const cosW0 = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * clamp(q, 0.1, 18));
  const a0 = 1 + alpha / amp;
  return {
    b0: (1 + alpha * amp) / a0,
    b1: (-2 * cosW0) / a0,
    b2: (1 - alpha * amp) / a0,
    a1: (-2 * cosW0) / a0,
    a2: (1 - alpha / amp) / a0,
  };
};

const stepOversampledChannel = (
  previous: number,
  current: number,
  shape: (sample: number) => number,
  pre: readonly BiquadCoeffs[],
  post: readonly BiquadCoeffs[],
  state: Float64Array,
  offset: number,
): number => {
  let output = 0;
  const delta = current - previous;
  for (let sub = 1; sub <= OVERSAMPLE_FACTOR; sub += 1) {
    let up = previous + (delta * sub) / OVERSAMPLE_FACTOR;
    for (let stage = 0; stage < pre.length; stage += 1) {
      up = stepBiquad(state, pre[stage]!, up, offset + stage * 4);
    }
    let shaped = shape(up);
    for (let stage = 0; stage < post.length; stage += 1) {
      shaped = stepBiquad(state, post[stage]!, shaped, offset + (pre.length + stage) * 4);
    }
    output = shaped;
  }
  return output;
};

/** Interpolate, shape and decimate a stereo frame in place using independent channel state. */
export const createOversampledStereoShaper = (
  rate: number,
  interpolationCutoff: number,
  decimationCutoff: number,
  shape: (sample: number) => number,
  afterDecimation?: (lr: Float64Array) => void,
): ((lr: Float64Array) => void) => {
  const oversampledRate = rate * OVERSAMPLE_FACTOR;
  const pre = INTERPOLATION_QS.map((q) =>
    rbjCoeffs('low', interpolationCutoff, q, oversampledRate),
  );
  const post = DECIMATION_QS.map((q) => rbjCoeffs('low', decimationCutoff, q, oversampledRate));
  const stride = 4 * (pre.length + post.length);
  const state = new Float64Array(2 * stride);
  const previous = new Float64Array(2);
  return (lr) => {
    const left = lr[0]!;
    const right = lr[1]!;
    lr[0] = stepOversampledChannel(previous[0]!, left, shape, pre, post, state, 0);
    lr[1] = stepOversampledChannel(previous[1]!, right, shape, pre, post, state, stride);
    previous[0] = left;
    previous[1] = right;
    if (afterDecimation) afterDecimation(lr);
  };
};

/** Compute low- or high-shelf biquad filter coefficients. */
export const shelfCoeffs = (
  kind: 'low' | 'high',
  hz: number,
  db: number,
  rate: number,
): BiquadCoeffs => {
  const amp = 10 ** (db / 40);
  const w0 = (TAU * clamp(hz, 20, rate * 0.45)) / rate;
  const cosW0 = Math.cos(w0);
  const beta = 2 * Math.sqrt(amp) * Math.sin(w0) * Math.SQRT1_2;
  const s = kind === 'low' ? 1 : -1;
  const a0 = amp + 1 + s * (amp - 1) * cosW0 + beta;
  return {
    b0: (amp * (amp + 1 - s * (amp - 1) * cosW0 + beta)) / a0,
    b1: (s * 2 * amp * (amp - 1 - s * (amp + 1) * cosW0)) / a0,
    b2: (amp * (amp + 1 - s * (amp - 1) * cosW0 - beta)) / a0,
    a1: (-s * 2 * (amp - 1 + s * (amp + 1) * cosW0)) / a0,
    a2: (amp + 1 + s * (amp - 1) * cosW0 - beta) / a0,
  };
};

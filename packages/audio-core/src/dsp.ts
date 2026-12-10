import { clamp } from '@ashfox/internal-contracts';

export interface BiquadCoeffs {
  readonly b0: number;
  readonly b1: number;
  readonly b2: number;
  readonly a1: number;
  readonly a2: number;
}

const TAU = Math.PI * 2;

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

const lowpassCoeffs = (hz: number, q: number, rate: number): BiquadCoeffs => {
  const w0 = (TAU * clamp(hz, 20, rate * 0.45)) / rate;
  const cosW0 = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  const b1 = (1 - cosW0) / a0;
  return { b0: b1 * 0.5, b1, b2: b1 * 0.5, a1: (-2 * cosW0) / a0, a2: (1 - alpha) / a0 };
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
  const pre = INTERPOLATION_QS.map((q) => lowpassCoeffs(interpolationCutoff, q, oversampledRate));
  const post = DECIMATION_QS.map((q) => lowpassCoeffs(decimationCutoff, q, oversampledRate));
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

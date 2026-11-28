export interface BiquadCoeffs {
  readonly b0: number;
  readonly b1: number;
  readonly b2: number;
  readonly a1: number;
  readonly a2: number;
}

const TAU = Math.PI * 2;

/** Clamp `value` to the inclusive range `[min, max]`. */
export const clamp = (value: number, min: number, max: number): number =>
  Math.max(min, Math.min(max, value));

/** Advance a Direct-Form I biquad filter one sample in-place (`s = [x1, x2, y1, y2]`). */
export const stepBiquad = (s: Float64Array, c: BiquadCoeffs, x: number): number => {
  const y = c.b0 * x + c.b1 * s[0]! + c.b2 * s[1]! - c.a1 * s[2]! - c.a2 * s[3]!;
  s[1] = s[0]!;
  s[0] = x;
  s[3] = s[2]!;
  s[2] = y;
  return y;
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

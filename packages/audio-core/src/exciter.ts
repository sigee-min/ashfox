import { clamp } from '@ashfox/internal-contracts';
import type { VoiceExciterSpec } from './contract';
import { shelfCoeffs, stepBiquad, type BiquadCoeffs } from './dsp';
import { createSvf } from './filter';

const OS = 4;
const PRE_QS = [0.541196100146197, 1.3065629648763766] as const;
const POST_QS = [0.5176380902050415, Math.SQRT1_2, 1.9318516525781366] as const;

const lpCoeffs = (hz: number, q: number, rate: number): BiquadCoeffs => {
  const w0 = (2 * Math.PI * clamp(hz, 20, rate * 0.45)) / rate;
  const cosW0 = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  const b1 = (1 - cosW0) / a0;
  return { b0: b1 * 0.5, b1, b2: b1 * 0.5, a1: (-2 * cosW0) / a0, a2: (1 - alpha) / a0 };
};

const stepAt = (s: Float64Array, off: number, c: BiquadCoeffs, x: number): number => {
  const y =
    c.b0 * x + c.b1 * s[off]! + c.b2 * s[off + 1]! - c.a1 * s[off + 2]! - c.a2 * s[off + 3]!;
  s[off + 1] = s[off]!;
  s[off] = x;
  s[off + 3] = s[off + 2]!;
  s[off + 2] = y;
  return y;
};

const shapeExciterChannel = (
  x0: number,
  x1: number,
  drive: number,
  preC: readonly BiquadCoeffs[],
  postC: readonly BiquadCoeffs[],
  state: Float64Array,
  baseOff: number,
): number => {
  let out = 0;
  const delta = x1 - x0;
  for (let sub = 1; sub <= OS; sub += 1) {
    let up = x0 + (delta * sub) / OS;
    for (let s = 0; s < preC.length; s += 1) up = stepAt(state, baseOff + s * 4, preC[s]!, up);
    // Smooth 2nd + 3rd harmonic exciter: creates crisp 2.5-12 kHz presence harmonics.
    const y0 = Math.tanh(drive * up) + 0.45 * Math.tanh(drive * up * up);
    let y = y0;
    for (let s = 0; s < postC.length; s += 1) {
      y = stepAt(state, baseOff + (preC.length + s) * 4, postC[s]!, y);
    }
    out = y;
  }
  return out;
};

/**
 * Create a 4x-oversampled high-frequency presence and air harmonic exciter
 * operating on upper-mid/presence energy (2.5-12 kHz) without low-end mud.
 */
export const createVoiceExciter = (
  spec: VoiceExciterSpec | undefined,
  rate: number,
): ((lr: Float64Array) => void) | null => {
  if (!spec || spec.amount <= 0) return null;
  const amount = clamp(spec.amount, 0, 2);
  const splitHz = clamp(spec.freq ?? 2400, 1200, 8000);
  const airTilt = clamp(spec.air ?? 0.5, 0, 1);
  const drive = 1.6 + amount * 2.2;
  const osRate = rate * OS;
  const preC = PRE_QS.map((q) => lpCoeffs(Math.min(16500, rate * 0.36), q, osRate));
  const postC = POST_QS.map((q) => lpCoeffs(Math.min(12600, rate * 0.34), q, osRate));
  const stages = preC.length + postC.length;
  const osState = new Float64Array(2 * 4 * stages);
  const stride = 4 * stages;
  const prev = new Float64Array(2);
  const hpL = createSvf('highpass', rate);
  const hpR = createSvf('highpass', rate);
  const bandHpL = createSvf('highpass', rate);
  const bandHpR = createSvf('highpass', rate);
  const shelfC = shelfCoeffs('high', 5500, -1 + airTilt * 5.0, rate);
  const shelfSL = new Float64Array(4);
  const shelfSR = new Float64Array(4);
  const mix = amount * 0.72;

  return (lr: Float64Array): void => {
    const inL = lr[0]!;
    const inR = lr[1]!;
    const sideL = hpL(inL, splitHz * 0.72, 0.75);
    const sideR = hpR(inR, splitHz * 0.72, 0.75);
    const satL = shapeExciterChannel(prev[0]!, sideL, drive, preC, postC, osState, 0);
    const satR = shapeExciterChannel(prev[1]!, sideR, drive, preC, postC, osState, stride);
    prev[0] = sideL;
    prev[1] = sideR;
    const harmL = stepBiquad(shelfSL, shelfC, bandHpL(satL, splitHz, 0.7071));
    const harmR = stepBiquad(shelfSR, shelfC, bandHpR(satR, splitHz, 0.7071));
    lr[0] = inL + harmL * mix;
    lr[1] = inR + harmR * mix;
  };
};

import { clamp } from '@ashfox/internal-contracts';
import type { VoiceExciterSpec } from './contract';
import { createOversampledStereoShaper, shelfCoeffs, stepBiquad } from './dsp';
import { createSvf } from './filter';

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
  const oversample = createOversampledStereoShaper(
    rate,
    Math.min(16500, rate * 0.36),
    Math.min(12600, rate * 0.34),
    // Smooth 2nd + 3rd harmonic exciter for presence and air.
    (x) => Math.tanh(drive * x) + 0.45 * Math.tanh(drive * x * x),
  );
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
    lr[0] = hpL(inL, splitHz * 0.72, 0.75);
    lr[1] = hpR(inR, splitHz * 0.72, 0.75);
    oversample(lr);
    const harmL = stepBiquad(shelfSL, shelfC, bandHpL(lr[0]!, splitHz, 0.7071));
    const harmR = stepBiquad(shelfSR, shelfC, bandHpR(lr[1]!, splitHz, 0.7071));
    lr[0] = inL + harmL * mix;
    lr[1] = inR + harmR * mix;
  };
};

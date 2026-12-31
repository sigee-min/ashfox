import { clamp } from '@ashfox/internal-contracts';
import type { MaterialSource } from './contract';
import { evaluate } from './curve';
import { createDryContact } from './dryContact';
import { buildModalBank, stepModalBank, updateModalCoeffs } from './modal';

const RATE = 48000;

const sampleCtrlHz = (
  source: MaterialSource,
  initialHz: number,
  pitchShift: number,
  i: number,
  totalFrames: number,
  lastImpactFrame: number,
  isScrape: boolean,
  dropCents: number,
  dropFrames: number,
  splashAmt: number,
  splashFrames: number,
  impactVel: number,
): number => {
  const u = i / Math.max(1, totalFrames - 1);
  const baseHz =
    typeof source.pitch === 'number' ? initialHz : evaluate(source.pitch, u) * pitchShift;
  const local = i - lastImpactFrame;
  const dropCentsNow =
    !isScrape && dropCents > 0 && local < dropFrames * 4
      ? dropCents * Math.exp((-3 * local) / dropFrames)
      : 0;
  const splashCentsNow =
    !isScrape && splashAmt > 0 && local < splashFrames * 4
      ? splashAmt * impactVel * 75 * Math.exp((-3 * local) / splashFrames)
      : 0;
  return baseHz * Math.pow(2, (dropCentsNow + splashCentsNow) / 1200);
};

// Material: twin-mode beating, impact tension splash, 3-stage contact, stereo dispersion.
export const createMaterial = (
  source: MaterialSource,
  totalFrames: number,
  pitchShift: number,
  random: () => number,
): ((i: number, outLR: Float64Array) => void) => {
  const { pitchDrop, pitchDropTime } = source.material;
  const hardness = clamp(source.hardness ?? 0.6, 0, 1);
  const brightness = clamp(source.brightness ?? 0.65, 0, 1);
  const splashAmt = clamp(source.splash ?? 0, 0, 1);
  const initialHz = evaluate(source.pitch, 0) * pitchShift;
  const { bank, avgR } = buildModalBank(source, initialHz, RATE, hardness, brightness, random);
  const excite = createDryContact(
    source,
    RATE,
    totalFrames,
    hardness,
    brightness,
    splashAmt,
    avgR,
    random,
  );
  const isScrape = source.strike === 'scrape';
  const dropFrames = Math.max(1, Math.round(pitchDropTime * RATE));
  const splashFrames = Math.round(0.016 * RATE);
  const dropCents = pitchDrop * (0.5 + 0.5 * hardness);
  let lastHz = initialHz,
    ctrlAge = 0;
  return (i: number, outLR: Float64Array): void => {
    const { body, upper, lastImpactFrame, impactVel } = excite(i, lastHz);
    if (ctrlAge <= 0 || lastImpactFrame === i) {
      const effHz = sampleCtrlHz(
        source,
        initialHz,
        pitchShift,
        i,
        totalFrames,
        lastImpactFrame,
        isScrape,
        dropCents,
        dropFrames,
        splashAmt,
        splashFrames,
        impactVel,
      );
      if (effHz !== lastHz) {
        lastHz = effHz;
        updateModalCoeffs(bank, effHz, RATE);
      }
      ctrlAge = 16;
    }
    ctrlAge--;
    stepModalBank(bank, body, upper, outLR);
  };
};

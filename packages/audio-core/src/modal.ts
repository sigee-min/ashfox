import { clamp } from '@ashfox/internal-contracts';
import type { MaterialSource } from './contract';
import { TAU } from './dsp';

const HF_ROLLOFF_START_HZ = 8000;
const HF_CUTOFF_HZ = 14000;

interface ModalBank {
  readonly count: number;
  readonly ratios: Float64Array;
  readonly gains: Float64Array;
  readonly qEff: Float64Array;
  readonly panL: Float64Array;
  readonly panR: Float64Array;
  readonly upperMask: Float64Array;
  readonly r: Float64Array;
  readonly a: Float64Array;
  readonly b: Float64Array;
  readonly exc: Float64Array;
  readonly y1: Float64Array;
  readonly y2: Float64Array;
}

export const updateModalCoeffs = (bank: ModalBank, baseHz: number, rate: number): void => {
  for (let k = 0; k < bank.count; k++) {
    const hz = baseHz * bank.ratios[k]!;
    if (hz >= HF_CUTOFF_HZ) {
      bank.r[k] = bank.a[k] = bank.b[k] = bank.exc[k] = 0;
      continue;
    }
    const hfFade =
      hz > HF_ROLLOFF_START_HZ
        ? 0.5 *
          (1 +
            Math.cos((Math.PI * (hz - HF_ROLLOFF_START_HZ)) / (HF_CUTOFF_HZ - HF_ROLLOFF_START_HZ)))
        : 1;
    const effectiveQ = Math.max(2.5, bank.qEff[k]! / (1 + Math.pow(hz / 3200, 1.8)));
    const r = Math.exp((-Math.PI * hz) / (effectiveQ * rate));
    const theta = (TAU * hz) / rate;
    bank.r[k] = r;
    bank.a[k] = 2 * r * Math.cos(theta);
    bank.b[k] = r * r;
    bank.exc[k] = Math.sin(theta) * hfFade;
  }
};

const setModeStereo = (
  bank: ModalBank,
  idx: number,
  pan: number,
  ratio: number,
  q: number,
  gain: number,
  isUpper: boolean,
): void => {
  const angle = ((clamp(pan, -1, 1) + 1) * Math.PI) / 4;
  bank.ratios[idx] = ratio;
  bank.qEff[idx] = q;
  bank.gains[idx] = gain;
  bank.panL[idx] = Math.cos(angle);
  bank.panR[idx] = Math.sin(angle);
  bank.upperMask[idx] = isUpper ? 1 : 0;
};

export const buildModalBank = (
  source: MaterialSource,
  initialHz: number,
  rate: number,
  hardness: number,
  brightness: number,
  random: () => number,
) => {
  const {
    ratios,
    q: baseQ,
    highDamping,
    inharmonicity,
    compression,
    modeSpacing,
  } = source.material;
  const baseCount = Math.max(4, Math.min(32, Math.round(source.modes ?? 22)));
  const twinBeat = clamp(source.twinBeat ?? 0, 0, 1);
  const twinPairs = twinBeat > 0 ? Math.min(baseCount, 10) : 0;
  const totalCount = baseCount + twinPairs;
  const size = clamp(source.size ?? 1, 0.25, 4);
  const spread = clamp(source.stereoSpread ?? 0.35, 0, 1);
  const sizeDecay = Math.pow(size, 0.45);
  const dampScale = 0.35 + clamp(source.damping ?? 0.3, 0, 1) * 3.2;
  const bank: ModalBank = {
    count: totalCount,
    ratios: new Float64Array(totalCount),
    gains: new Float64Array(totalCount),
    qEff: new Float64Array(totalCount),
    panL: new Float64Array(totalCount),
    panR: new Float64Array(totalCount),
    upperMask: new Float64Array(totalCount),
    r: new Float64Array(totalCount),
    a: new Float64Array(totalCount),
    b: new Float64Array(totalCount),
    exc: new Float64Array(totalCount),
    y1: new Float64Array(totalCount),
    y2: new Float64Array(totalCount),
  };
  let gainSum = 0;
  let write = 0;
  for (let k = 0; k < baseCount; k++) {
    const jitter = 1 + (random() * 2 - 1) * 0.004 * (1 + k * 0.08);
    const base =
      k < ratios.length
        ? ratios[k]!
        : ratios[ratios.length - 1]! + (k - ratios.length + 1) * modeSpacing;
    const sheared = compression > 0 ? base / Math.sqrt(1 + compression * base * base) : base;
    const ratio =
      Math.pow(sheared * (1 + inharmonicity * k * 0.25), 1 - 0.06 * Math.log2(size)) * jitter;
    const q = Math.max(
      3,
      (baseQ * sizeDecay) /
        (Math.pow(Math.max(0.5, ratio), highDamping * (1.35 - 0.55 * brightness)) * dampScale),
    );
    const bodyBoost = k < 4 ? 1 + Math.max(0, size - 1) * 0.28 : 1;
    const brightRoll = 1 / (1 + k * (1.28 - 0.9 * brightness) * (1.15 - 0.55 * hardness));
    const g = (bodyBoost * brightRoll) / (1 + 0.14 * k);
    const pan =
      ((k & 1) === 0 ? -1 : 1) * spread * (0.45 + 0.55 * (k / Math.max(1, baseCount - 1)));
    const isUpper = k >= Math.floor(baseCount * 0.35);
    if (k < twinPairs) {
      const detune = (0.0025 + 0.0035 * twinBeat) * (0.75 + 0.5 * random());
      setModeStereo(bank, write, pan * 0.85, ratio * (1 - detune), q, g * 0.52, isUpper);
      setModeStereo(
        bank,
        write + 1,
        -pan * 0.85,
        ratio * (1 + detune),
        q * 0.97,
        g * 0.48,
        isUpper,
      );
      write += 2;
    } else {
      setModeStereo(bank, write++, pan, ratio, q, g, isUpper);
    }
    gainSum += g;
  }
  for (let k = 0; k < totalCount; k++) bank.gains[k] /= gainSum;
  updateModalCoeffs(bank, initialHz, rate);
  let rSum = 0;
  let active = 0;
  for (let k = 0; k < totalCount; k++) {
    if (bank.r[k]! > 0) {
      rSum += bank.r[k]!;
      active += 1;
    }
  }
  return { bank, avgR: active > 0 ? rSum / active : 0 };
};

export const stepModalBank = (
  bank: ModalBank,
  xBody: number,
  xSplash: number,
  outLR: Float64Array,
): void => {
  let sumL = 0;
  let sumR = 0;
  for (let k = 0; k < bank.count; k++) {
    const y =
      bank.a[k]! * bank.y1[k]! -
      bank.b[k]! * bank.y2[k]! +
      bank.exc[k]! * (xBody + xSplash * bank.upperMask[k]!);
    bank.y2[k] = bank.y1[k]!;
    bank.y1[k] = y;
    const weighted = y * bank.gains[k]!;
    sumL += weighted * bank.panL[k]!;
    sumR += weighted * bank.panR[k]!;
  }
  outLR[0] = sumL;
  outLR[1] = sumR;
};

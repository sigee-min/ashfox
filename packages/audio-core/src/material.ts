import { clamp } from '@ashfox/internal-contracts';
import type { MaterialPreset, MaterialSource } from './contract';
import { evaluate } from './curve';

const RATE = 48000;
const TAU = Math.PI * 2;
const HF_ROLLOFF_START_HZ = 8000;
const HF_CUTOFF_HZ = 14000;

const MATERIAL_RATIOS: Record<MaterialPreset, readonly number[]> = {
  steel: [1, 2.756, 5.404, 8.933, 13.344, 15.12, 18.64, 21.8, 25.4, 29.1, 33.2, 37.5],
  iron: [1, 1.52, 2.18, 2.89, 3.64, 4.41, 5.23, 6.11, 7.04, 8.02, 9.05, 10.12],
  bronze: [0.5, 1, 1.188, 1.504, 2.0, 2.514, 3.011, 3.58, 4.02, 4.56, 5.13, 5.72],
  bell: [0.5, 1, 1.188, 1.504, 2.0, 2.514, 3.011, 3.52, 4.005, 4.51, 5.02, 5.56],
  wood: [1, 1.92, 2.78, 3.98, 5.25, 6.84, 9.0, 11.4, 14.5, 17.2, 20.1, 23.4],
  stone: [1, 1.46, 2.11, 2.79, 3.48, 4.32, 5.18, 6.09, 7.04, 8.05, 9.12, 10.25],
  glass: [1, 2.32, 4.18, 6.27, 8.64, 11.28, 13.92, 16.85, 19.9, 23.1, 26.4, 29.8],
  ceramic: [1, 1.84, 2.67, 3.74, 4.91, 6.18, 7.52, 8.95, 10.48, 12.11, 13.84, 15.66],
  bone: [1, 1.72, 2.58, 3.65, 4.82, 6.14, 7.58, 9.14, 10.82, 12.62, 14.54, 16.56],
  leather: [1, 1.594, 2.136, 2.296, 2.653, 2.918, 3.156, 3.501, 3.6, 4.06, 4.35, 4.68],
};

// [baseQ, hfDampExp, inharmonicity, transientWeight, scrapeNoise, pitchDropCents, pitchDropSec, shearFactor, modeStep]
const MATERIAL_PARAMS: Record<MaterialPreset, readonly number[]> = {
  steel: [760, 0.78, 0.018, 0.42, 0.32, 0, 0.01, 0.0022, 4.9],
  iron: [210, 0.62, 0.048, 0.5, 0.55, 0, 0.01, 0.0005, 1.18],
  bronze: [540, 0.68, 0.022, 0.36, 0.34, 0, 0.01, 0.0003, 0.7],
  bell: [1250, 0.52, 0.014, 0.3, 0.25, 0, 0.01, 0.0002, 0.62],
  wood: [78, 0.88, 0.03, 0.56, 0.48, 45, 0.014, 0.0012, 3.5],
  stone: [68, 0.72, 0.056, 0.88, 0.82, 35, 0.012, 0.0008, 1.3],
  glass: [1680, 0.62, 0.012, 0.44, 0.28, 0, 0.01, 0.0015, 3.6],
  ceramic: [440, 0.65, 0.024, 0.72, 0.5, 0, 0.01, 0.0008, 2.0],
  bone: [115, 0.68, 0.032, 0.66, 0.54, 25, 0.01, 0.0009, 2.3],
  leather: [52, 0.82, 0.02, 0.48, 0.42, 260, 0.035, 0, 0.35],
};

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

const updateModalCoeffs = (bank: ModalBank, baseHz: number): void => {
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
    const r = Math.exp((-Math.PI * hz) / (effectiveQ * RATE));
    const theta = (TAU * hz) / RATE;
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

const buildModalBank = (
  source: MaterialSource,
  ratios: readonly number[],
  p: readonly number[],
  initialHz: number,
  hardness: number,
  brightness: number,
  random: () => number,
) => {
  const [baseQ, hfDampExp, inharmonicity, , , , , shearFactor, modeStep] = p;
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
        : ratios[ratios.length - 1]! + (k - ratios.length + 1) * modeStep!;
    const sheared = shearFactor! > 0 ? base / Math.sqrt(1 + shearFactor! * base * base) : base;
    const ratio =
      Math.pow(sheared * (1 + inharmonicity! * k * 0.25), 1 - 0.06 * Math.log2(size)) * jitter;
    const q = Math.max(
      3,
      (baseQ! * sizeDecay) /
        (Math.pow(Math.max(0.5, ratio), hfDampExp! * (1.35 - 0.55 * brightness)) * dampScale),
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
  updateModalCoeffs(bank, initialHz);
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

const buildBounces = (source: MaterialSource, totalFrames: number, random: () => number) => {
  const count =
    (source.strike ?? 'mallet') === 'bounce'
      ? Math.max(1, Math.min(6, Math.round(source.bounces ?? 3)))
      : 1;
  const times = new Float64Array(count);
  const vels = new Float64Array(count);
  vels[0] = 1;
  if (count === 1) return { times, vels, count };
  const span = Math.min(totalFrames * 0.68, (0.12 + 0.085 * count) * RATE);
  const weights = new Float64Array(count - 1);
  let weightSum = 0;
  for (let k = 0; k < count - 1; k++) {
    const w = Math.pow(0.62, k) * (0.94 + random() * 0.12);
    weights[k] = w;
    weightSum += w;
  }
  let acc = 0;
  for (let k = 1; k < count; k++) {
    acc += (weights[k - 1]! / weightSum) * span;
    times[k] = Math.round(acc);
    vels[k] = Math.pow(0.62, k) * (0.92 + random() * 0.16);
  }
  return { times, vels, count };
};

const stepModalBank = (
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
  const p = MATERIAL_PARAMS[source.material]!;
  const transientWeight = p[3]!;
  const scrapeNoise = p[4]!;
  const hardness = clamp(source.hardness ?? 0.6, 0, 1);
  const brightness = clamp(source.brightness ?? 0.65, 0, 1);
  const splashAmt = clamp(source.splash ?? 0, 0, 1);
  const initialHz = evaluate(source.pitch, 0) * pitchShift;
  const { bank, avgR } = buildModalBank(
    source,
    MATERIAL_RATIOS[source.material],
    p,
    initialHz,
    hardness,
    brightness,
    random,
  );
  const { times, vels, count: bounceCount } = buildBounces(source, totalFrames, random);
  const isScrape = source.strike === 'scrape';
  const pulseFrames = Math.max(4, Math.round((0.001 + (1 - hardness) * 0.013) * RATE));
  const dropFrames = Math.max(1, Math.round(p[6]! * RATE));
  const splashFrames = Math.round(0.016 * RATE);
  const dropCents = p[5]! * (0.5 + 0.5 * hardness);
  const scrapeScale = Math.sqrt(Math.max(0.001, 1 - avgR * avgR)) * 1.45;
  const slapFrames = Math.max(12, Math.round(0.0018 * RATE));
  const shockFrames = Math.round(0.025 * RATE);
  let bounceIdx = 0,
    lastImpactFrame = 0,
    impactVel = 1,
    slapEnv = 1,
    shockEnv = 1,
    splashEnv = splashAmt,
    slipPhase = 0,
    noiseLp = 0,
    modPhase = random(),
    lastHz = initialHz,
    ctrlAge = 0;

  return (i: number, outLR: Float64Array): void => {
    let xBody = 0;
    let xSplash = 0;
    if (isScrape) {
      const u = i / Math.max(1, totalFrames - 1);
      const env = Math.min(1, u / 0.08) * Math.min(1, (1 - u) / 0.08 + 0.15);
      modPhase = (modPhase + 4.2 / RATE) % 1;
      const mod = 0.65 + 0.35 * Math.sin(TAU * modPhase);
      slipPhase +=
        (clamp(lastHz * (0.25 + 0.45 * hardness) * mod, 45, 480) * (0.85 + random() * 0.3)) / RATE;
      let slip = 0;
      if (slipPhase >= 1) {
        slipPhase -= 1;
        slip = (0.5 + 0.5 * hardness) * (0.6 + 0.8 * random());
      }
      const rawNoise = random() * 2 - 1;
      noiseLp += (0.15 + 0.65 * brightness) * (rawNoise - noiseLp);
      const friction = (rawNoise - noiseLp * (1 - brightness * 0.5)) * scrapeNoise;
      xBody = (slip + friction * mod * (0.35 + 0.65 * hardness)) * env * scrapeScale;
    } else {
      while (bounceIdx + 1 < bounceCount && i >= times[bounceIdx + 1]!) {
        bounceIdx++;
        lastImpactFrame = i;
        impactVel = vels[bounceIdx]!;
        slapEnv = shockEnv = 1;
        splashEnv = splashAmt * impactVel;
        ctrlAge = 0;
      }
      const local = i - lastImpactFrame;
      let airSlap = 0;
      if (local < slapFrames) {
        const snapDecay = Math.exp(-local / (0.00042 * RATE));
        const impactSign = local === 0 ? 1 : random() * 2 - 1;
        airSlap =
          (snapDecay * (0.45 + 0.4 * hardness) + impactSign * 0.55 * hardness * snapDecay) *
          slapEnv *
          transientWeight;
        slapEnv *= 0.94;
      }
      let shock = 0;
      if (local < pulseFrames)
        shock =
          (0.5 * (1 - Math.cos((TAU * (local + 0.5)) / pulseFrames))) /
          Math.sqrt(pulseFrames * 0.4);
      if (local < shockFrames && shockEnv > 0.002) {
        shock +=
          (random() * 2 - 1) *
          transientWeight *
          (0.25 + 0.75 * hardness) *
          shockEnv *
          (0.45 + 0.55 * brightness);
        shockEnv *= 0.992 - 0.008 * hardness;
      }
      if (splashEnv > 0.003) {
        xSplash = (random() * 2 - 1) * splashEnv * (0.7 + 0.6 * brightness);
        splashEnv *= 0.995;
      }
      xBody = (airSlap + shock) * impactVel;
    }
    if (ctrlAge <= 0) {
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
        updateModalCoeffs(bank, effHz);
      }
      ctrlAge = 16;
    }
    ctrlAge--;
    stepModalBank(bank, xBody, xSplash, outLR);
  };
};

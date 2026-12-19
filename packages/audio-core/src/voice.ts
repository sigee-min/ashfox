import { clamp01, smoothstep01 } from '@ashfox/internal-contracts';
import type { VocalSource } from './contract';
import { evaluate } from './curve';
import { createSvf } from './filter';

const TAU = Math.PI * 2;
const RATTLE_SLOTS = 2;
const WIDTH_RING = 32;
const WIDTH_MASK = WIDTH_RING - 1;

const VOWEL_TABLE: Record<string, readonly [readonly number[], readonly number[]]> = {
  oo: [
    [300, 870, 2240, 3200],
    [60, 85, 110, 150],
  ],
  ah: [
    [730, 1090, 2440, 3400],
    [85, 95, 120, 160],
  ],
  aa: [
    [660, 1720, 2410, 3300],
    [80, 105, 125, 160],
  ],
  eh: [
    [530, 1840, 2480, 3400],
    [70, 100, 125, 160],
  ],
  ee: [
    [270, 2290, 3010, 3550],
    [55, 100, 130, 165],
  ],
  ih: [
    [390, 1990, 2550, 3450],
    [60, 95, 125, 160],
  ],
  oh: [
    [450, 800, 2350, 3250],
    [70, 85, 115, 155],
  ],
  uh: [
    [640, 1190, 2390, 3350],
    [75, 95, 120, 160],
  ],
  aw: [
    [570, 840, 2410, 3300],
    [75, 85, 120, 155],
  ],
  er: [
    [490, 1350, 1690, 3300],
    [70, 90, 110, 155],
  ],
};

interface CascadeNode {
  a: number;
  b: number;
  c: number;
  y1: number;
  y2: number;
  lastHz: number;
  lastBw: number;
}
interface RattleGrain {
  active: boolean;
  env: number;
  decay: number;
  a: number;
  b: number;
  gain: number;
  y1: number;
  y2: number;
}

const refreshFormants = (
  source: VocalSource,
  stops: readonly (readonly [readonly number[], readonly number[]])[],
  cascade: readonly CascadeNode[],
  hzBuf: Float64Array,
  bwBuf: Float64Array,
  progress: number,
  rate: number,
): void => {
  if (stops.length === 1) {
    for (let k = 0; k < 4; k++) {
      hzBuf[k] = stops[0]![0][k]!;
      bwBuf[k] = stops[0]![1][k]!;
    }
  } else {
    const pos = clamp01(progress) * (stops.length - 1);
    const idx = Math.min(stops.length - 2, Math.floor(pos));
    const w = smoothstep01(pos - idx);
    const [fa, bwa] = stops[idx]!;
    const [fb, bwb] = stops[idx + 1]!;
    for (let k = 0; k < 4; k++) {
      hzBuf[k] = fa[k]! * Math.pow(fb[k]! / fa[k]!, w);
      bwBuf[k] = bwa[k]! + (bwb[k]! - bwa[k]!) * w;
    }
  }
  if (source.formants?.length) {
    const len = Math.min(4, source.formants.length);
    for (let k = 0; k < len; k++) hzBuf[k] = evaluate(source.formants[k]!, progress);
    if (len === 3) hzBuf[3] = Math.max(hzBuf[2]! + 500, 3400);
  }
  if (source.bandwidths?.length) {
    const len = Math.min(4, source.bandwidths.length);
    for (let k = 0; k < len; k++) bwBuf[k] = source.bandwidths[k]!;
  }
  for (let k = 0; k < 4; k++) {
    const node = cascade[k]!;
    const clampedHz = Math.max(60, Math.min(rate * 0.44, hzBuf[k]!));
    if (clampedHz === node.lastHz && bwBuf[k]! === node.lastBw) continue;
    node.lastHz = clampedHz;
    node.lastBw = bwBuf[k]!;
    const radius = Math.exp((-Math.PI * node.lastBw) / rate);
    node.b = 2 * radius * Math.cos((TAU * clampedHz) / rate);
    node.c = radius * radius;
    node.a = 1 - node.b + node.c;
  }
};

const stepRattle = (
  pool: readonly RattleGrain[],
  rattleAmt: number,
  pulse: number,
  rate: number,
  random: () => number,
): number => {
  if (rattleAmt <= 0) return 0;
  let sum = 0;
  for (let k = 0; k < RATTLE_SLOTS; k++) {
    const g = pool[k]!;
    if (!g.active && Math.abs(random()) < rattleAmt * (0.008 + 0.045 * Math.abs(pulse))) {
      const hz = 420 + (random() * 0.5 + 0.5) * 920;
      const bw = 95 + (random() * 0.5 + 0.5) * 140;
      const r = Math.exp((-Math.PI * bw) / rate);
      g.active = true;
      g.env = 0.55 + 0.45 * Math.abs(random());
      g.decay = Math.exp(-1 / (0.004 * rate));
      g.a = 2 * r * Math.cos((TAU * hz) / rate);
      g.b = r * r;
      g.gain = 1 - r;
      g.y1 = g.y2 = 0;
    }
    if (!g.active) continue;
    const y = g.gain * (random() * g.env) + g.a * g.y1 - g.b * g.y2;
    g.y2 = g.y1;
    g.y1 = y;
    g.env *= g.decay;
    if (g.env < 0.004) g.active = false;
    sum += y;
  }
  return sum * rattleAmt * 0.9;
};

const lfPulse = (phase: number, openDur: number, breathAmt: number): number => {
  const ta = 0.012 + breathAmt * 0.02;
  const tp = openDur * 0.72;
  if (phase < openDur) {
    const raw = Math.exp(3.1 * (phase - openDur)) * Math.sin((Math.PI * phase) / tp);
    return raw > 0 ? raw * 0.58 : raw;
  }
  const eEnd = Math.exp(-Math.max(0.02, 1 - openDur) / ta);
  return (
    (Math.sin((Math.PI * openDur) / tp) * (Math.exp(-(phase - openDur) / ta) - eEnd)) /
    Math.max(1e-6, 1 - eEnd)
  );
};

const createNasalFilter = (rate: number) => {
  const nasalW = (TAU * 2500) / rate;
  const nasalAlpha = Math.sin(nasalW) / (2 * 3.5);
  const nasalA0 = 1 + nasalAlpha;
  const nasalB0 = 1 / nasalA0;
  const nasalB1 = (-2 * Math.cos(nasalW)) / nasalA0;
  const nasalA2 = (1 - nasalAlpha) / nasalA0;
  const buzzR = Math.exp((-Math.PI * 160) / rate);
  const buzzA = 2 * buzzR * Math.cos((TAU * 1050) / rate);
  const buzzB = buzzR * buzzR;
  const buzzGain = 1 - buzzR;
  let nx1 = 0,
    nx2 = 0,
    ny1 = 0,
    ny2 = 0,
    by1 = 0,
    by2 = 0;
  return (out: number, nasalAmt: number): number => {
    const notched = nasalB0 * out + nasalB1 * nx1 + nasalB0 * nx2 - nasalB1 * ny1 - nasalA2 * ny2;
    nx2 = nx1;
    nx1 = out;
    ny2 = ny1;
    ny1 = notched;
    const attenuated = out * (1 - nasalAmt * 0.78) + notched * (nasalAmt * 0.78);
    const buzz = buzzGain * attenuated + buzzA * by1 - buzzB * by2;
    by2 = by1;
    by1 = buzz;
    return attenuated + buzz * (nasalAmt * 0.85);
  };
};

const createGlottalState = (
  jitterAmt: number,
  roughAmt: number,
  growlAmt: number,
  random: () => number,
) => {
  let phase = 0,
    cycle = 0,
    detune = 1,
    strength = 1,
    chaos = 0.37,
    periodScale = 1,
    cycleGain = 1,
    openDur = 0.56,
    fryEnv = 0;
  return (freq: number, rate: number, breathAmt: number): number => {
    phase += (freq * detune) / (rate * periodScale);
    if (phase >= 1) {
      phase -= 1;
      cycle++;
      const nextChaos = 3.85 * chaos * (1 - chaos);
      chaos = nextChaos > 0.05 && nextChaos < 0.95 ? nextChaos : 0.37;
      detune = Math.pow(2, random() * jitterAmt * 0.1);
      strength = 1 - roughAmt * (0.5 + 0.5 * Math.sin(cycle * 2.399963));
      if (growlAmt <= 0) {
        periodScale = cycleGain = 1;
        openDur = 0.56;
      } else {
        const odd = (cycle & 1) === 1;
        periodScale = 1 + (odd ? 0.22 : -0.18) * growlAmt + (chaos - 0.5) * 0.14 * growlAmt;
        cycleGain = odd ? 1 - 0.62 * growlAmt : 1 + 0.24 * growlAmt;
        openDur = 0.56 + (odd ? 0.06 : -0.05) * growlAmt;
        fryEnv = Math.min(1, fryEnv + growlAmt * (0.35 + 0.65 * chaos));
      }
    }
    const lf = lfPulse(phase, openDur, breathAmt);
    const fry = fryEnv > 0.01 && phase > openDur - 0.06 ? -fryEnv * 0.35 : 0;
    fryEnv *= 0.996;
    return (lf + fry) * strength * cycleGain;
  };
};

// Cascade 4-formant LF-glottal vocal synthesis with vowel trajectory, chaotic growl, and rattle.
export const createVoice = (
  source: VocalSource,
  rate: number,
  pitchShift: number,
  random: () => number,
  breath: () => number,
): ((progress: number, outLR: Float64Array) => void) => {
  const jitterAmt = clamp01(source.jitter ?? 0);
  const roughAmt = clamp01(source.roughness ?? 0);
  const breathAmt = clamp01(source.breath ?? 0);
  const growlAmt = clamp01(source.growl ?? 0);
  const chestAmt = clamp01(source.chest ?? 0.25);
  const nasalAmt = clamp01(source.nasal ?? 0);
  const rattleAmt = clamp01(source.rattle ?? 0);
  const biteAmt = clamp01(source.bite ?? 0);
  const widthDelay = Math.max(1, Math.min(WIDTH_RING - 2, Math.round(rate * 0.00018)));
  const stops = (source.vowels ?? '')
    .split('->')
    .map((p) => VOWEL_TABLE[p.trim().toLowerCase()])
    .filter((v): v is readonly [readonly number[], readonly number[]] => v !== undefined);
  if (stops.length === 0) stops.push(VOWEL_TABLE.ah!);
  const cascade: CascadeNode[] = Array.from({ length: 4 }, () => ({
    a: 1,
    b: 0,
    c: 0,
    y1: 0,
    y2: 0,
    lastHz: -1,
    lastBw: -1,
  }));
  const chestTheta = (TAU * 140) / rate;
  const chestR = Math.exp((-Math.PI * 72) / rate);
  const chestA = 2 * chestR * Math.cos(chestTheta);
  const chestB = chestR * chestR;
  const chestGain = (1 - chestR) * 2 * Math.sin(chestTheta);
  const applyNasal = createNasalFilter(rate);
  const biteBp = createSvf('bandpass', rate);
  const rattlePool: RattleGrain[] = Array.from({ length: RATTLE_SLOTS }, () => ({
    active: false,
    env: 0,
    decay: 0.99,
    a: 0,
    b: 0,
    gain: 0,
    y1: 0,
    y2: 0,
  }));
  const hzBuf = new Float64Array(4);
  const bwBuf = new Float64Array(4);
  const io = new Float64Array(4);
  const widthRing = new Float64Array(WIDTH_RING);
  const nextPulse = createGlottalState(jitterAmt, roughAmt, growlAmt, random);
  let chestY1 = 0,
    chestY2 = 0,
    widthIdx = 0,
    ctrlAge = 0;

  return (progress: number, outLR: Float64Array): void => {
    const pulse = nextPulse(evaluate(source.pitch, progress) * pitchShift, rate, breathAmt);
    const breathSig = breathAmt === 0 ? 0 : breath() * breathAmt * (0.22 + Math.abs(pulse) * 0.78);
    const rattleSig = stepRattle(rattlePool, rattleAmt, pulse, rate, random);
    const rawExc = pulse * 0.45 + breathSig * 0.35 + rattleSig * 0.35;
    const dcExc = rawExc - io[0]! + 0.997 * io[1]!;
    io[0] = rawExc;
    io[1] = dcExc;
    if (ctrlAge <= 0) {
      refreshFormants(source, stops, cascade, hzBuf, bwBuf, progress, rate);
      ctrlAge = 16;
    }
    ctrlAge--;
    let out = dcExc;
    for (let k = 0; k < 4; k++) {
      const node = cascade[k]!;
      const y = node.a * out + node.b * node.y1 - node.c * node.y2;
      node.y2 = node.y1;
      node.y1 = y;
      out = y;
    }
    if (chestAmt > 0) {
      const cy = chestGain * pulse + chestA * chestY1 - chestB * chestY2;
      chestY2 = chestY1;
      chestY1 = cy;
      out += cy * chestAmt * 0.65;
    }
    if (nasalAmt > 0) out = applyNasal(out, nasalAmt);
    if (biteAmt > 0) {
      const drive = out * 2.4 + pulse * 0.75;
      out +=
        biteBp(Math.tanh(drive + 0.4 * drive * drive) + breathSig * 0.35, 4200, 0.68) *
        biteAmt *
        2.4;
    }
    const mono = Math.tanh(out * 0.85);
    const ap = -0.22 * mono + io[2]! + 0.22 * io[3]!;
    io[2] = mono;
    io[3] = ap;
    widthRing[widthIdx] = ap;
    const delayed = widthRing[(widthIdx - widthDelay) & WIDTH_MASK]!;
    widthIdx = (widthIdx + 1) & WIDTH_MASK;
    const airSpread = (breathSig * 0.16 + rattleSig * 0.22) * 0.5;
    outLR[0] = mono * 0.92 + delayed * 0.08 + airSpread;
    outLR[1] = ap * 0.92 + mono * 0.08 - airSpread;
  };
};

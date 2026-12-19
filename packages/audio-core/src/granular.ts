import { clamp, lerp, smoothstep01 } from '@ashfox/internal-contracts';
import type { GranularSource, GranularTexture } from './contract';
import { evaluate } from './curve';

const TAU = Math.PI * 2;
const MAX_GRAINS = 24;
const RING_SIZE = 64;
const RING_MASK = RING_SIZE - 1;
const HANN_SIZE = 256;
const HANN_LUT = Float64Array.from(
  { length: HANN_SIZE + 1 },
  (_, i) => 0.5 * (1 - Math.cos((TAU * i) / HANN_SIZE)),
);

type GrainMode = 'crackle' | 'bandpass' | 'droplet' | 'airflow' | 'spark' | 'bubble';
interface TexturePreset {
  readonly defaultHz: number;
  readonly defaultGrainMs: number;
  readonly defaultSpread: number;
  readonly mode: GrainMode;
  readonly qMin: number;
  readonly qMax: number;
  readonly chirpMin: number;
  readonly chirpMax: number;
  readonly ampScale: number;
}

const TEXTURE_PRESETS: Record<GranularTexture, TexturePreset> = {
  ember: {
    defaultHz: 2400,
    defaultGrainMs: 11,
    defaultSpread: 0.7,
    mode: 'crackle',
    qMin: 1.5,
    qMax: 5.5,
    chirpMin: -0.15,
    chirpMax: 0.1,
    ampScale: 1.0,
  },
  gravel: {
    defaultHz: 1150,
    defaultGrainMs: 14,
    defaultSpread: 0.65,
    mode: 'bandpass',
    qMin: 1.8,
    qMax: 4.5,
    chirpMin: -0.1,
    chirpMax: 0.05,
    ampScale: 1.1,
  },
  water: {
    defaultHz: 950,
    defaultGrainMs: 22,
    defaultSpread: 0.8,
    mode: 'droplet',
    qMin: 3.0,
    qMax: 8.0,
    chirpMin: -0.25,
    chirpMax: 0.45,
    ampScale: 0.95,
  },
  foliage: {
    defaultHz: 2800,
    defaultGrainMs: 26,
    defaultSpread: 0.45,
    mode: 'bandpass',
    qMin: 1.2,
    qMax: 3.0,
    chirpMin: -0.05,
    chirpMax: 0.05,
    ampScale: 0.95,
  },
  wind: {
    defaultHz: 520,
    defaultGrainMs: 55,
    defaultSpread: 0.4,
    mode: 'airflow',
    qMin: 2.0,
    qMax: 5.5,
    chirpMin: -0.2,
    chirpMax: 0.25,
    ampScale: 0.85,
  },
  spark: {
    defaultHz: 3200,
    defaultGrainMs: 16,
    defaultSpread: 0.75,
    mode: 'spark',
    qMin: 2.5,
    qMax: 6.0,
    chirpMin: -0.45,
    chirpMax: 0.55,
    ampScale: 0.85,
  },
  bubble: {
    defaultHz: 380,
    defaultGrainMs: 32,
    defaultSpread: 0.6,
    mode: 'bubble',
    qMin: 6.0,
    qMax: 12.0,
    chirpMin: 150,
    chirpMax: 500,
    ampScale: 0.85,
  },
};

interface GrainSlot {
  active: boolean;
  age: number;
  dur: number;
  amp: number;
  freq: number;
  freqEnd: number;
  phase: number;
  noiseState: number;
  pan: number;
  panL: number;
  panR: number;
  itdFrames: number;
  sign: number;
  q: number;
  svfAge: number;
  a1: number;
  a2: number;
  a3: number;
  ic1: number;
  ic2: number;
}

const stepBandpass = (slot: GrainSlot, x: number, hz: number, rate: number): number => {
  if (slot.svfAge <= 0) {
    const g = Math.tan((Math.PI * clamp(hz, 30, rate * 0.44)) / rate);
    const k = 1 / Math.max(0.5, slot.q);
    slot.a1 = 1 / (1 + g * (g + k));
    slot.a2 = g * slot.a1;
    slot.a3 = g * slot.a2;
    slot.svfAge = 16;
  }
  slot.svfAge--;
  const v3 = x - slot.ic2;
  const v1 = slot.a1 * slot.ic1 + slot.a2 * v3;
  const v2 = slot.ic2 + slot.a2 * slot.ic1 + slot.a3 * v3;
  slot.ic1 = 2 * v1 - slot.ic1;
  slot.ic2 = 2 * v2 - slot.ic2;
  return v1;
};

const MODE_SAMPLERS: Record<
  GrainMode,
  (slot: GrainSlot, instHz: number, t: number, rate: number, rand: () => number) => number
> = {
  bubble: (slot, instHz, t, rate, rand) => {
    slot.phase = (slot.phase + (TAU * instHz) / rate) % TAU;
    return Math.sin(slot.phase) + (t < 0.06 ? (1 - t / 0.06) * (rand() * 2 - 1) * 0.14 : 0);
  },
  spark: (slot, instHz, _t, rate, rand) => {
    slot.phase = (slot.phase + (TAU * instHz) / rate) % TAU;
    return (
      Math.sin(slot.phase + 1.45 * Math.sin(slot.phase * 2.71)) * 0.8 + (rand() * 2 - 1) * 0.25
    );
  },
  crackle: (slot, instHz, t, rate, rand) => {
    const white = rand() * 2 - 1;
    return (
      (t < 0.16 ? (1 - t / 0.16) * slot.sign * 0.9 : 0) +
      stepBandpass(slot, white, instHz, rate) * 1.4
    );
  },
  droplet: (slot, instHz, _t, rate, rand) => {
    slot.phase = (slot.phase + (TAU * instHz) / rate) % TAU;
    return (
      Math.sin(slot.phase) * 0.6 + stepBandpass(slot, rand() * 2 - 1, instHz * 1.35, rate) * 0.7
    );
  },
  bandpass: (slot, instHz, t, rate, rand) => {
    const dry = (rand() * 2 - 1) * (t < 0.15 ? 0.22 : 0.08);
    return stepBandpass(slot, rand() * 2 - 1, instHz, rate) * 1.45 + dry;
  },
  airflow: (slot, instHz, _t, rate, rand) => {
    slot.noiseState += 0.25 * (rand() * 2 - 1 - slot.noiseState);
    return stepBandpass(slot, slot.noiseState, instHz, rate) * 1.7;
  },
};

const spawnGrain = (
  pool: GrainSlot[],
  preset: TexturePreset,
  baseHz: number,
  grainMs: number,
  spread: number,
  ampScale: number,
  stereoWidth: number,
  itdMs: number,
  rate: number,
  rand: () => number,
): void => {
  const slot = pool.find((g) => !g.active);
  if (!slot) return;
  const rawMs = grainMs * (0.65 + rand() * 0.7);
  const durMs = preset.mode === 'bubble' ? clamp(rawMs, 15, 55) : rawMs;
  const freq = clamp(baseHz * Math.pow(2, (rand() * 2 - 1) * spread), 40, rate * 0.42);
  const chirpSpan = preset.chirpMin + rand() * (preset.chirpMax - preset.chirpMin);
  const pan = clamp((rand() * 2 - 1) * stereoWidth, -1, 1);
  const angle = ((pan + 1) * Math.PI) / 4;
  slot.active = true;
  slot.age = 0;
  slot.dur = Math.max(16, Math.min(Math.round(rate * 0.25), Math.round((durMs * rate) / 1000)));
  slot.amp = preset.ampScale * ampScale * (0.55 + 0.45 * rand());
  slot.freq = freq;
  slot.freqEnd =
    preset.mode === 'bubble'
      ? Math.min(rate * 0.42, freq + chirpSpan)
      : clamp(freq * (1 + chirpSpan), 40, rate * 0.42);
  slot.phase = rand() * TAU;
  slot.noiseState = 0;
  slot.pan = pan;
  slot.panL = Math.cos(angle);
  slot.panR = Math.sin(angle);
  // Saturate the pan- and rate-derived delay only at the interpolation ring capacity.
  slot.itdFrames =
    itdMs > 0 ? clamp((itdMs * (0.35 + 0.65 * Math.abs(pan)) * rate) / 1000, 0, RING_SIZE - 3) : 0;
  slot.sign = rand() >= 0.5 ? 1 : -1;
  slot.q = preset.qMin + rand() * (preset.qMax - preset.qMin);
  slot.svfAge = slot.ic1 = slot.ic2 = 0;
};

const stepGrains = (
  pool: GrainSlot[],
  ringL: Float64Array,
  ringR: Float64Array,
  ringIdx: number,
  sampler: (typeof MODE_SAMPLERS)[GrainMode],
  rate: number,
  grainRand: () => number,
  outLR: Float64Array,
): number => {
  let activeCount = 0;
  for (let k = 0; k < MAX_GRAINS; k++) if (pool[k]!.active) activeCount++;
  const norm = activeCount > 1 ? 1 / Math.sqrt(activeCount * 0.65) : 1;
  for (let k = 0; k < MAX_GRAINS; k++) {
    const slot = pool[k]!;
    if (!slot.active) continue;
    const t = (slot.age + 0.5) / slot.dur;
    const pos = t * HANN_SIZE;
    const idx = pos | 0;
    const env = HANN_LUT[idx]! + (HANN_LUT[idx + 1]! - HANN_LUT[idx]!) * (pos - idx);
    const sig =
      sampler(slot, slot.freq + (slot.freqEnd - slot.freq) * t, t, rate, grainRand) *
      env *
      slot.amp *
      norm;
    const d0 = Math.floor(slot.itdFrames);
    const frac = slot.itdFrames - d0;
    if (slot.pan >= 0) {
      ringR[ringIdx] += sig * slot.panR;
      const gL = sig * slot.panL;
      ringL[(ringIdx + d0) & RING_MASK] += gL * (1 - frac);
      ringL[(ringIdx + d0 + 1) & RING_MASK] += gL * frac;
    } else {
      ringL[ringIdx] += sig * slot.panL;
      const gR = sig * slot.panR;
      ringR[(ringIdx + d0) & RING_MASK] += gR * (1 - frac);
      ringR[(ringIdx + d0 + 1) & RING_MASK] += gR * frac;
    }
    if (++slot.age >= slot.dur) slot.active = false;
  }
  outLR[0] = ringL[ringIdx]!;
  outLR[1] = ringR[ringIdx]!;
  ringL[ringIdx] = 0;
  ringR[ringIdx] = 0;
  return (ringIdx + 1) & RING_MASK;
};

// True-stereo stochastic micro-grain cloud with constant-power pan and fractional ITD Haas delay.
export const createGranular = (
  source: GranularSource,
  rate: number,
  length: number,
  pitchShift: number,
  grainRand: () => number,
  turbRand: () => number,
): ((i: number, outLR: Float64Array) => void) => {
  const preset = TEXTURE_PRESETS[source.texture];
  const sampler = MODE_SAMPLERS[preset.mode];
  const pool: GrainSlot[] = Array.from({ length: MAX_GRAINS }, () => ({
    active: false,
    age: 0,
    dur: 1,
    amp: 0,
    freq: 440,
    freqEnd: 440,
    phase: 0,
    noiseState: 0,
    pan: 0,
    panL: Math.SQRT1_2,
    panR: Math.SQRT1_2,
    itdFrames: 0,
    sign: 1,
    q: 2,
    svfAge: 0,
    a1: 0,
    a2: 0,
    a3: 0,
    ic1: 0,
    ic2: 0,
  }));
  const ringL = new Float64Array(RING_SIZE);
  const ringR = new Float64Array(RING_SIZE);
  let ringIdx = 0;
  const slowStep = Math.max(64, Math.round(rate * 0.14));
  const fastStep = Math.max(32, Math.round(rate * 0.045));
  let slowFrame = 0,
    slowPrev = turbRand(),
    slowNext = turbRand();
  let fastFrame = 0,
    fastPrev = turbRand(),
    fastNext = turbRand();
  const invLen = 1 / Math.max(1, length - 1);
  const grainMs = source.grainMs ?? preset.defaultGrainMs;
  const spread = source.spread ?? preset.defaultSpread;
  const burstAmt = source.burstiness ?? 0.25;
  const turbAmt = source.turbulence ?? 0.3;
  const stereoWidth = clamp(source.stereoWidth ?? 0.75, 0, 1);
  const itdMs = source.itdMs ?? 0.28;
  let burstRemaining = 0,
    burstCountdown = 0;

  return (i: number, outLR: Float64Array): void => {
    const u = i * invLen;
    if (slowFrame >= slowStep) {
      slowPrev = slowNext;
      slowNext = turbRand();
      slowFrame = 0;
    }
    if (fastFrame >= fastStep) {
      fastPrev = fastNext;
      fastNext = turbRand();
      fastFrame = 0;
    }
    const turbVal =
      0.7 * lerp(slowPrev, slowNext, smoothstep01(slowFrame++ / slowStep)) +
      0.3 * lerp(fastPrev, fastNext, smoothstep01(fastFrame++ / fastStep));
    const turbMod = Math.max(0.15, 1 + turbAmt * (turbVal * 2 - 1) * 0.85);
    const baseHz =
      (source.pitch !== undefined ? evaluate(source.pitch, u) : preset.defaultHz) *
      pitchShift *
      (1 + turbAmt * (turbVal - 0.5) * 0.15);
    if (grainRand() < Math.min(0.25, (evaluate(source.density, u) * turbMod) / rate)) {
      spawnGrain(
        pool,
        preset,
        baseHz,
        grainMs,
        spread,
        0.7 + 0.3 * turbVal,
        stereoWidth,
        itdMs,
        rate,
        grainRand,
      );
      if (burstAmt > 0 && grainRand() < burstAmt) {
        burstRemaining = 1 + Math.floor(grainRand() * 3);
        burstCountdown = Math.round((0.004 + 0.014 * grainRand()) * rate);
      }
    }
    if (burstRemaining > 0 && --burstCountdown <= 0) {
      spawnGrain(
        pool,
        preset,
        baseHz,
        grainMs * 0.8,
        spread,
        0.65,
        stereoWidth,
        itdMs,
        rate,
        grainRand,
      );
      burstRemaining--;
      burstCountdown = Math.round((0.004 + 0.014 * grainRand()) * rate);
    }
    ringIdx = stepGrains(pool, ringL, ringR, ringIdx, sampler, rate, grainRand, outLR);
  };
};

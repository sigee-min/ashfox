import { clamp } from '@ashfox/internal-contracts';
import type { ParticlesSource, ParticleTexture } from './contract';
import { evaluate } from './curve';

const TAU = Math.PI * 2;
const MAX_IMPULSES = 32;

interface ParticlePreset {
  readonly defaultHz: number;
  readonly defaultMs: number;
  readonly qMin: number;
  readonly qMax: number;
  readonly clickBias: number;
}

const PARTICLE_PRESETS: Record<ParticleTexture, ParticlePreset> = {
  gravel: { defaultHz: 3200, defaultMs: 1.4, qMin: 1.8, qMax: 5.5, clickBias: 0.65 },
  wood: { defaultHz: 2400, defaultMs: 1.8, qMin: 2.8, qMax: 7.5, clickBias: 0.45 },
  bone: { defaultHz: 3600, defaultMs: 1.3, qMin: 3.5, qMax: 9.0, clickBias: 0.72 },
  metal: { defaultHz: 4800, defaultMs: 2.6, qMin: 6.0, qMax: 16.0, clickBias: 0.55 },
  ember: { defaultHz: 4400, defaultMs: 0.85, qMin: 1.6, qMax: 4.5, clickBias: 0.82 },
  fizz: { defaultHz: 5600, defaultMs: 0.75, qMin: 2.2, qMax: 6.5, clickBias: 0.5 },
};

interface ImpulseSlot {
  active: boolean;
  age: number;
  dur: number;
  amp: number;
  panL: number;
  panR: number;
  a: number;
  b: number;
  y1: number;
  y2: number;
  click: number;
  decay: number;
}

const createSlotPool = (): ImpulseSlot[] =>
  Array.from({ length: MAX_IMPULSES }, () => ({
    active: false,
    age: 0,
    dur: 1,
    amp: 0,
    panL: Math.SQRT1_2,
    panR: Math.SQRT1_2,
    a: 0,
    b: 0,
    y1: 0,
    y2: 0,
    click: 0,
    decay: 0.9,
  }));

const initImpulse = (
  slot: ImpulseSlot,
  preset: ParticlePreset,
  baseHz: number,
  impulseMs: number,
  spread: number,
  crispness: number,
  stereoWidth: number,
  ampScale: number,
  rate: number,
  rand: () => number,
): void => {
  const durMs = clamp(impulseMs * (0.55 + rand() * 0.9), 0.2, 3.5);
  const dur = Math.max(8, Math.round((durMs * rate) / 1000));
  const hz = clamp(
    baseHz * Math.pow(2, (rand() * 2 - 1) * spread),
    120,
    Math.min(13200, rate * 0.42),
  );
  const q = preset.qMin + rand() * (preset.qMax - preset.qMin);
  const r = Math.exp((-Math.PI * hz) / (q * rate));
  const theta = (TAU * hz) / rate;
  const pan = clamp((rand() * 2 - 1) * stereoWidth, -1, 1);
  const angle = ((pan + 1) * Math.PI) / 4;
  const sign = rand() >= 0.5 ? 1 : -1;

  slot.active = true;
  slot.age = 0;
  slot.dur = dur;
  slot.amp = ampScale * (0.5 + 0.5 * rand()) * sign;
  slot.panL = Math.cos(angle);
  slot.panR = Math.sin(angle);
  slot.a = 2 * r * Math.cos(theta);
  slot.b = r * r;
  slot.y1 = Math.sin(theta) * (1 - crispness * 0.35);
  slot.y2 = 0;
  slot.click = (preset.clickBias * 0.6 + crispness * 0.5) * sign;
  slot.decay = Math.exp(-3.5 / dur);
};

const spawnImpulse = (
  pool: ImpulseSlot[],
  preset: ParticlePreset,
  baseHz: number,
  impulseMs: number,
  spread: number,
  crispness: number,
  stereoWidth: number,
  ampScale: number,
  rate: number,
  rand: () => number,
): void => {
  let slot: ImpulseSlot | undefined;
  for (let k = 0; k < pool.length; k += 1) {
    if (!pool[k]!.active) {
      slot = pool[k];
      break;
    }
  }
  if (!slot) return;
  initImpulse(
    slot,
    preset,
    baseHz,
    impulseMs,
    spread,
    crispness,
    stereoWidth,
    ampScale,
    rate,
    rand,
  );
};

const stepImpulsePool = (pool: ImpulseSlot[], outLR: Float64Array): void => {
  let sumL = 0;
  let sumR = 0;
  let active = 0;
  for (let k = 0; k < MAX_IMPULSES; k++) {
    const s = pool[k]!;
    if (!s.active) continue;
    active++;
    const y = s.a * s.y1 - s.b * s.y2;
    s.y2 = s.y1;
    s.y1 = y;
    const snap = s.age < 3 ? s.click * (1 - s.age / 3) : 0;
    const sig = (y * s.amp + snap) * Math.pow(s.decay, s.age);
    sumL += sig * s.panL;
    sumR += sig * s.panR;
    s.age++;
    if (s.age >= s.dur) s.active = false;
  }
  const norm = active > 1 ? 1 / Math.sqrt(1 + 0.45 * (active - 1)) : 1;
  outLR[0] = sumL * norm;
  outLR[1] = sumR * norm;
};

interface ParticleEngine {
  readonly source: ParticlesSource;
  readonly preset: ParticlePreset;
  readonly pool: ImpulseSlot[];
  readonly rate: number;
  readonly invLen: number;
  readonly pitchShift: number;
  readonly impulseMs: number;
  readonly spread: number;
  readonly burstiness: number;
  readonly crispness: number;
  readonly stereoWidth: number;
  readonly rand: () => number;
  clusterLeft: number;
  clusterGap: number;
}

const sampleParticleFrame = (e: ParticleEngine, i: number, outLR: Float64Array): void => {
  const u = i * e.invLen;
  const baseHz =
    (e.source.pitch !== undefined ? evaluate(e.source.pitch, u) : e.preset.defaultHz) *
    e.pitchShift;
  const prob = Math.min(0.4, evaluate(e.source.density, u) / e.rate);

  if (i === 0 || e.rand() < prob) {
    spawnImpulse(
      e.pool,
      e.preset,
      baseHz,
      e.impulseMs,
      e.spread,
      e.crispness,
      e.stereoWidth,
      i === 0 ? 1.0 : 0.72 + 0.28 * e.rand(),
      e.rate,
      e.rand,
    );
    if (e.burstiness > 0 && e.rand() < e.burstiness) {
      e.clusterLeft = 1 + Math.floor(e.rand() * 3);
      e.clusterGap = Math.max(2, Math.round((0.0004 + 0.0018 * e.rand()) * e.rate));
    }
  }
  if (e.clusterLeft > 0 && --e.clusterGap <= 0) {
    spawnImpulse(
      e.pool,
      e.preset,
      baseHz * (0.85 + 0.35 * e.rand()),
      e.impulseMs * 0.8,
      e.spread,
      e.crispness,
      e.stereoWidth,
      0.85,
      e.rate,
      e.rand,
    );
    e.clusterLeft--;
    e.clusterGap = Math.max(2, Math.round((0.0004 + 0.0018 * e.rand()) * e.rate));
  }
  stepImpulsePool(e.pool, outLR);
};

/**
 * Stochastic Poisson micro-impulse engine for 0.2-3.5ms crisp foley contacts,
 * gravel/stone steps, splintering, mechanical bolt clacks, fire crackles, and fizz.
 */
export const createParticles = (
  source: ParticlesSource,
  rate: number,
  length: number,
  pitchShift: number,
  rand: () => number,
): ((i: number, outLR: Float64Array) => void) => {
  const preset = PARTICLE_PRESETS[source.texture];
  const engine: ParticleEngine = {
    source,
    preset,
    pool: createSlotPool(),
    rate,
    invLen: 1 / Math.max(1, length - 1),
    pitchShift,
    impulseMs: clamp(source.impulseMs ?? preset.defaultMs, 0.2, 3.5),
    spread: clamp(source.spread ?? 0.65, 0, 1.5),
    burstiness: clamp(source.burstiness ?? 0.45, 0, 1),
    crispness: clamp(source.crispness ?? 0.75, 0, 1),
    stereoWidth: clamp(source.stereoWidth ?? 0.65, 0, 1),
    rand,
    clusterLeft: 0,
    clusterGap: 0,
  };
  return (i, outLR) => sampleParticleFrame(engine, i, outLR);
};

import { clamp } from '@ashfox/internal-contracts';
import type { ParticlesSource } from './contract';
import { evaluate } from './curve';

const TAU = Math.PI * 2;
const MAX_IMPULSES = 128;

export interface ImpulseStats {
  peak: number;
  overflow: number;
}

interface ImpulseSlot {
  previous: number;
  snapFrames: number;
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
    previous: 0,
    snapFrames: 1,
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

const spawnImpulse = (
  e: ParticleEngine,
  baseHz: number,
  impulseMs: number,
  ampScale: number,
): void => {
  // Keep ringing tails intact. Reject newest arrivals and report each rejection.
  if (e.active === MAX_IMPULSES) {
    e.stats.overflow++;
    return;
  }
  const slot = e.pool[e.active++]!;
  e.stats.peak = Math.max(e.stats.peak, e.active);
  const {
    source: { texture: bank },
    spread,
    crispness,
    stereoWidth,
    rate,
    rand,
  } = e;
  const durMs = clamp(impulseMs * (0.55 + rand() * 0.9), 0.2, 3.5);
  const dur = Math.max(8, Math.round((durMs * rate) / 1000));
  const hz = clamp(
    baseHz * Math.pow(2, (rand() * 2 - 1) * spread),
    120,
    Math.min(13200, rate * 0.42),
  );
  const q = bank.q[0] + rand() * (bank.q[1] - bank.q[0]);
  const r = Math.exp((-Math.PI * hz) / (q * rate));
  const theta = (TAU * hz) / rate;
  const pan = clamp((rand() * 2 - 1) * stereoWidth, -1, 1);
  const angle = ((pan + 1) * Math.PI) / 4;
  const sign = rand() >= 0.5 ? 1 : -1;

  slot.previous = 0;
  slot.snapFrames = Math.min(dur - 2, Math.max(4, Math.round(rate * 0.00018)));
  slot.age = 0;
  slot.dur = dur;
  slot.amp = (ampScale * (0.5 + 0.5 * rand()) * sign) / Math.max(0.25, 2 * Math.sin(theta / 2));
  slot.panL = Math.cos(angle);
  slot.panR = Math.sin(angle);
  slot.a = 2 * r * Math.cos(theta);
  slot.b = r * r;
  slot.y1 = Math.sin(theta) * (1 - crispness * 0.35);
  slot.y2 = 0;
  slot.click = ((bank.click * 0.6 + crispness * 0.5) * sign * ampScale * slot.snapFrames) / Math.PI;
  slot.decay = Math.exp(-3.5 / dur);
};

const stepImpulsePool = (e: ParticleEngine, outLR: Float64Array): void => {
  let sumL = 0,
    sumR = 0;
  const pool = e.pool;
  for (let k = 0; k < e.active;) {
    const s = pool[k]!;
    const y = s.a * s.y1 - s.b * s.y2;
    s.y2 = s.y1;
    s.y1 = y;
    const snap =
      s.age < s.snapFrames ? s.click * Math.sin((Math.PI * s.age) / s.snapFrames) ** 2 : 0;
    // Difference a tapered displacement. Each complete contact sums to zero,
    // including its bipolar onset, with a final silent frame before recycling.
    const release = clamp(((s.dur - 2 - s.age) * 4) / s.dur, 0, 1);
    const displacement = y * s.amp * release * release + snap;
    const sig = displacement - s.previous;
    s.previous = displacement;
    s.amp *= s.decay;
    sumL += sig * s.panL;
    sumR += sig * s.panR;
    if (++s.age === s.dur) {
      pool[k] = pool[--e.active]!;
      pool[e.active] = s;
    } else k++;
  }
  outLR[0] = sumL;
  outLR[1] = sumR;
};

interface ParticleEngine {
  readonly source: ParticlesSource;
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
  readonly stats: ImpulseStats;
  active: number;
  clusterLeft: number;
  clusterGap: number;
}

const sampleParticleFrame = (e: ParticleEngine, i: number, outLR: Float64Array): void => {
  const u = i * e.invLen;
  const bank = e.source.texture;
  const baseHz =
    (e.source.pitch !== undefined ? evaluate(e.source.pitch, u) : bank.pitch) * e.pitchShift;
  const prob = Math.min(0.4, evaluate(e.source.density, u) / e.rate);

  if (i === 0 || e.rand() < prob) {
    const count = i === 0 ? (e.source.burst ?? 1) : 1;
    const level =
      (i === 0 ? 1 : 0.72 + 0.28 * e.rand()) /
      Math.sqrt(1 + 0.45 * (Math.min(MAX_IMPULSES, e.active + count) - 1));
    for (let k = 0; k < count; k++) spawnImpulse(e, baseHz, e.impulseMs, level);
    if (e.burstiness > 0 && e.rand() < e.burstiness) {
      e.clusterLeft = 1 + Math.floor(e.rand() * 3);
      e.clusterGap = Math.max(2, Math.round((0.0004 + 0.0018 * e.rand()) * e.rate));
    }
  }
  if (e.clusterLeft > 0 && --e.clusterGap <= 0) {
    spawnImpulse(
      e,
      baseHz * (0.85 + 0.35 * e.rand()),
      e.impulseMs * 0.8,
      0.85 / Math.sqrt(1 + 0.45 * e.active),
    );
    e.clusterLeft--;
    e.clusterGap = Math.max(2, Math.round((0.0004 + 0.0018 * e.rand()) * e.rate));
  }
  stepImpulsePool(e, outLR);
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
  stats: ImpulseStats,
): ((i: number, outLR: Float64Array) => void) => {
  const engine: ParticleEngine = {
    source,
    pool: createSlotPool(),
    stats,
    active: 0,
    rate,
    invLen: 1 / Math.max(1, length - 1),
    pitchShift,
    impulseMs: clamp(source.impulseMs ?? source.texture.length, 0.2, 3.5),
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

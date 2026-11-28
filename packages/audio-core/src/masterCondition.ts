import type { MasterSpec } from './contract';
import { clamp, shelfCoeffs, stepBiquad, type BiquadCoeffs } from './dsp';

const butterworthCoeffs = (kind: 'low' | 'high', hz: number, rate: number): BiquadCoeffs => {
  const w0 = (2 * Math.PI * clamp(hz, 20, rate * 0.45)) / rate;
  const cosW0 = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * Math.SQRT1_2);
  const a0 = 1 + alpha;
  const b1 = kind === 'low' ? (1 - cosW0) / a0 : -(1 + cosW0) / a0;
  const b0 = kind === 'low' ? b1 * 0.5 : -b1 * 0.5;
  return { b0, b1, b2: b0, a1: (-2 * cosW0) / a0, a2: (1 - alpha) / a0 };
};

const bandpassCoeffs = (hz: number, q: number, rate: number): BiquadCoeffs => {
  const w0 = (2 * Math.PI * clamp(hz, 20, rate * 0.45)) / rate;
  const cosW0 = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  return {
    b0: alpha / a0,
    b1: 0,
    b2: -alpha / a0,
    a1: (-2 * cosW0) / a0,
    a2: (1 - alpha) / a0,
  };
};

const peakCoeffs = (hz: number, dbGain: number, q: number, rate: number): BiquadCoeffs => {
  const amp = 10 ** (dbGain / 40);
  const w0 = (2 * Math.PI * clamp(hz, 20, rate * 0.45)) / rate;
  const cosW0 = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha / amp;
  return {
    b0: (1 + alpha * amp) / a0,
    b1: (-2 * cosW0) / a0,
    b2: (1 - alpha * amp) / a0,
    a1: (-2 * cosW0) / a0,
    a2: (1 - alpha / amp) / a0,
  };
};

const softKneeGainDb = (over: number, ratio: number, knee: number): number => {
  const half = knee * 0.5;
  if (over <= -half) return 0;
  const slope = 1 / ratio - 1;
  if (over >= half) return slope * over;
  const t = over + half;
  return (slope * t * t) / (2 * knee);
};

const kWeightStages = (rate: number): readonly [BiquadCoeffs, BiquadCoeffs] => {
  const kShelf = Math.tan((Math.PI * 1681.974450955533) / rate);
  const vh = 10 ** (3.999843853973347 / 20);
  const vb = vh ** 0.4996667741545416;
  const qShelf = 0.7071752369554196;
  const a0S = 1 + kShelf / qShelf + kShelf * kShelf;
  const shelf: BiquadCoeffs = {
    b0: (vh + (vb * kShelf) / qShelf + kShelf * kShelf) / a0S,
    b1: (2 * (kShelf * kShelf - vh)) / a0S,
    b2: (vh - (vb * kShelf) / qShelf + kShelf * kShelf) / a0S,
    a1: (2 * (kShelf * kShelf - 1)) / a0S,
    a2: (1 - kShelf / qShelf + kShelf * kShelf) / a0S,
  };
  const kRlb = Math.tan((Math.PI * 38.13547087602444) / rate);
  const qRlb = 0.5003270373238773;
  const a0R = 1 + kRlb / qRlb + kRlb * kRlb;
  const rlb: BiquadCoeffs = {
    b0: 1 / a0R,
    b1: -2 / a0R,
    b2: 1 / a0R,
    a1: (2 * (kRlb * kRlb - 1)) / a0R,
    a2: (1 - kRlb / qRlb + kRlb * kRlb) / a0R,
  };
  return [shelf, rlb];
};

interface StereoBiquad {
  readonly c: BiquadCoeffs;
  readonly s0: Float64Array;
  readonly s1: Float64Array;
}

const mkBiquad = (c: BiquadCoeffs): StereoBiquad => ({
  c,
  s0: new Float64Array(4),
  s1: new Float64Array(4),
});

export interface Conditioner {
  readonly hpf: StereoBiquad;
  readonly punch: number;
  readonly attFast: number;
  readonly relFast: number;
  readonly attSlow: number;
  readonly relSlow: number;
  fast: number;
  slow: number;
  readonly glue: number;
  readonly glueAtt: number;
  readonly glueRel: number;
  readonly glueRatio: number;
  readonly glueMakeup: number;
  glueEnv: number;
  readonly warm: StereoBiquad | null;
  readonly air: StereoBiquad | null;
  readonly ultra: StereoBiquad;
  readonly harsh: StereoBiquad;
  readonly harshAtt: number;
  readonly harshRel: number;
  readonly bodyAtt: number;
  readonly bodyRel: number;
  harshEnv: number;
  bodyEnv: number;
  readonly width: number;
  readonly lpAlpha: number;
  bassSide: number;
  readonly kShelf: StereoBiquad;
  readonly kRlb: StereoBiquad;
}

/** Initialize the 7-stage conditioning filter bank and envelope followers. */
export const initConditioner = (policy: MasterSpec, rate: number): Conditioner => {
  const warmth = clamp(policy.warmth ?? 0, -1, 1);
  const air = clamp(policy.air ?? 0, -1, 1);
  const glue = clamp(policy.glue ?? 0, 0, 1);
  const [kShelfC, kRlbC] = kWeightStages(rate);
  return {
    hpf: mkBiquad(butterworthCoeffs('high', 20, rate)),
    punch: clamp(policy.punch ?? 0, -1, 1),
    attFast: Math.exp(-1 / (0.002 * rate)),
    relFast: Math.exp(-1 / (0.012 * rate)),
    attSlow: Math.exp(-1 / (0.02 * rate)),
    relSlow: Math.exp(-1 / (0.12 * rate)),
    fast: 0,
    slow: 0,
    glue,
    glueAtt: Math.exp(-1 / (0.01 * rate)),
    glueRel: Math.exp(-1 / (0.11 * rate)),
    glueRatio: 1 + glue * 3,
    glueMakeup: 10 ** ((glue * 1.5) / 20),
    glueEnv: 0,
    warm: warmth !== 0 ? mkBiquad(shelfCoeffs('low', 180, warmth * 4.5, rate)) : null,
    air: air !== 0 ? mkBiquad(peakCoeffs(9800, air * 4.2, 0.85, rate)) : null,
    ultra: mkBiquad(butterworthCoeffs('low', Math.min(15800, rate * 0.44), rate)),
    harsh: mkBiquad(bandpassCoeffs(6000, 1.4, rate)),
    harshAtt: Math.exp(-1 / (0.0015 * rate)),
    harshRel: Math.exp(-1 / (0.045 * rate)),
    bodyAtt: Math.exp(-1 / (0.02 * rate)),
    bodyRel: Math.exp(-1 / (0.08 * rate)),
    harshEnv: 0,
    bodyEnv: 0,
    width: clamp(policy.width ?? 1, 0, 1.5),
    lpAlpha: 1 - Math.exp((-2 * Math.PI * 150) / rate),
    bassSide: 0,
    kShelf: mkBiquad(kShelfC),
    kRlb: mkBiquad(kRlbC),
  };
};

const stepDeHarshGain = (st: Conditioner, harshMag: number, bodyMag: number): number => {
  const hc = harshMag > st.harshEnv ? st.harshAtt : st.harshRel;
  const bc = bodyMag > st.bodyEnv ? st.bodyAtt : st.bodyRel;
  st.harshEnv = hc * st.harshEnv + (1 - hc) * harshMag;
  st.bodyEnv = bc * st.bodyEnv + (1 - bc) * bodyMag;
  const thresh = Math.max(0.025, 0.44 * st.bodyEnv);
  const overDb = 20 * Math.log10(Math.max(st.harshEnv, 1e-12) / thresh);
  const grDb = Math.max(-5.5, softKneeGainDb(overDb, 4, 3));
  return grDb < 0 ? 10 ** (grDb / 20) : 1;
};

const stepPunchAndGlue = (st: Conditioner, peak: number, rms: number): number => {
  let gain = 1;
  if (st.punch !== 0) {
    const cf = peak > st.fast ? st.attFast : st.relFast;
    const cs = peak > st.slow ? st.attSlow : st.relSlow;
    st.fast = cf * st.fast + (1 - cf) * peak;
    st.slow = cs * st.slow + (1 - cs) * peak;
    const diff = clamp((st.fast - st.slow) / (st.slow + 0.02), -0.5, 1.5);
    gain = Math.max(0.1, 1 + st.punch * 1.4 * diff);
  }
  if (st.glue > 0) {
    const det = 0.5 * (peak * gain + rms * gain);
    const coeff = det > st.glueEnv ? st.glueAtt : st.glueRel;
    st.glueEnv = coeff * st.glueEnv + (1 - coeff) * det;
    const grDb = softKneeGainDb(20 * Math.log10(Math.max(st.glueEnv, 1e-12)) + 14, st.glueRatio, 6);
    gain *= 10 ** (grDb / 20) * st.glueMakeup;
  }
  return gain;
};

/** Run fused conditioning and optional K-weighted power accumulation on mono PCM. */
export const runMonoConditioning = (
  work: Float64Array,
  st: Conditioner,
  power: Float64Array | null,
): void => {
  for (let i = 0; i < work.length; i += 1) {
    let x = stepBiquad(st.hpf.s0, st.hpf.c, work[i]!);
    const mag = Math.abs(x);
    x *= stepPunchAndGlue(st, mag, mag);
    const harsh = stepBiquad(st.harsh.s0, st.harsh.c, x);
    x += (stepDeHarshGain(st, Math.abs(harsh), Math.abs(x)) - 1) * harsh;
    if (st.warm) x = stepBiquad(st.warm.s0, st.warm.c, x);
    if (st.air) x = stepBiquad(st.air.s0, st.air.c, x);
    x = stepBiquad(st.ultra.s0, st.ultra.c, x);
    work[i] = x;
    if (power) {
      const k0 = stepBiquad(st.kRlb.s0, st.kRlb.c, stepBiquad(st.kShelf.s0, st.kShelf.c, x));
      power[i] = k0 * k0;
    }
  }
};

/** Run fused conditioning, bass-mono width, and K-weighted power accumulation on stereo PCM. */
export const runStereoConditioning = (
  work: Float64Array,
  st: Conditioner,
  power: Float64Array | null,
): void => {
  const frames = work.length / 2;
  for (let i = 0; i < frames; i += 1) {
    let l = stepBiquad(st.hpf.s0, st.hpf.c, work[i * 2]!);
    let r = stepBiquad(st.hpf.s1, st.hpf.c, work[i * 2 + 1]!);
    const dynGain = stepPunchAndGlue(
      st,
      Math.max(Math.abs(l), Math.abs(r)),
      Math.hypot(l, r) * Math.SQRT1_2,
    );
    l *= dynGain;
    r *= dynGain;
    const harshL = stepBiquad(st.harsh.s0, st.harsh.c, l);
    const harshR = stepBiquad(st.harsh.s1, st.harsh.c, r);
    const deHarshG = stepDeHarshGain(
      st,
      Math.max(Math.abs(harshL), Math.abs(harshR)),
      Math.hypot(l, r) * Math.SQRT1_2,
    );
    l += (deHarshG - 1) * harshL;
    r += (deHarshG - 1) * harshR;
    if (st.warm) {
      l = stepBiquad(st.warm.s0, st.warm.c, l);
      r = stepBiquad(st.warm.s1, st.warm.c, r);
    }
    if (st.air) {
      l = stepBiquad(st.air.s0, st.air.c, l);
      r = stepBiquad(st.air.s1, st.air.c, r);
    }
    l = stepBiquad(st.ultra.s0, st.ultra.c, l);
    r = stepBiquad(st.ultra.s1, st.ultra.c, r);
    const mid = 0.5 * (l + r);
    const side = 0.5 * (l - r);
    st.bassSide += st.lpAlpha * (side - st.bassSide);
    const highSide = (side - st.bassSide) * st.width;
    const outL = mid + highSide;
    const outR = mid - highSide;
    work[i * 2] = outL;
    work[i * 2 + 1] = outR;
    if (power) {
      const k0 = stepBiquad(st.kRlb.s0, st.kRlb.c, stepBiquad(st.kShelf.s0, st.kShelf.c, outL));
      const k1 = stepBiquad(st.kRlb.s1, st.kRlb.c, stepBiquad(st.kShelf.s1, st.kShelf.c, outR));
      power[i] = k0 * k0 + k1 * k1;
    }
  }
};

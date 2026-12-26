import { clamp } from '@ashfox/internal-contracts';
import type { ShockwaveSource } from './contract';
import { evaluate } from './curve';
import { createSvf } from './filter';

const TAU = Math.PI * 2;

interface ShockwaveParams {
  readonly rate: number;
  readonly invLen: number;
  readonly pitchShift: number;
  readonly riseSec: number;
  readonly posSec: number;
  readonly dcPole: number;
  readonly pitchDropSec: number;
  readonly punchSec: number;
  readonly punchAmt: number;
  readonly crackAmt: number;
  readonly tailAmt: number;
  readonly driveGain: number;
  readonly spread: number;
  readonly crackDecay: number;
  readonly tailDecay: number;
}

interface ShockwaveState {
  punchPhase: number;
  crackEnv: number;
  tailEnv: number;
  dcX: number;
  dcY: number;
}

type SvfNode = ReturnType<typeof createSvf>;

interface ShockwaveEngine {
  readonly source: ShockwaveSource;
  readonly p: ShockwaveParams;
  readonly st: ShockwaveState;
  readonly crackHp: SvfNode;
  readonly crackLp: SvfNode;
  readonly tailLpL: SvfNode;
  readonly tailLpR: SvfNode;
  readonly tailHpL: SvfNode;
  readonly tailHpR: SvfNode;
  readonly rand: () => number;
}

const friedlanderWave = (t: number, riseSec: number, posSec: number, rate: number): number => {
  if (t < riseSec) {
    const r = clamp((t + 1 / rate) / riseSec, 0, 1);
    return Math.pow(r, 0.45);
  }
  const u = (t - riseSec) / posSec;
  if (u > 6) return 0;
  return (1 - u) * Math.exp(-1.85 * u);
};

const stepDcBlock = (st: ShockwaveState, x: number, pole: number): number => {
  const y = x - st.dcX + pole * st.dcY;
  st.dcX = x;
  st.dcY = y;
  return y;
};

const sampleShockwaveFrame = (e: ShockwaveEngine, i: number, outLR: Float64Array): void => {
  const { p, st } = e;
  const t = i / p.rate;
  const u = i * p.invLen;

  // 1. Sub-millisecond Friedlander N-wave front + supersonic 3.6-10.2 kHz air crack.
  const nWave = friedlanderWave(t, p.riseSec, p.posSec, p.rate);
  const rawNoiseL = e.rand() * 2 - 1;
  const rawNoiseR = e.rand() * 2 - 1;
  const shockSnap = nWave * 0.9 + rawNoiseL * st.crackEnv * 1.05;
  const crackSig = e.crackLp(e.crackHp(shockSnap, 3100, 0.75), 9200, 0.75) * p.crackAmt;
  st.crackEnv *= p.crackDecay;

  // 2. Fast pitch-dropping saturated chest sub-punch (e.g. 160 Hz -> 42 Hz in ~25 ms).
  const targetHz = clamp(evaluate(e.source.pitch, u) * p.pitchShift, 20, 2000);
  const dropHz = targetHz * (1 + 2.8 * Math.exp(-t / p.pitchDropSec));
  st.punchPhase = (st.punchPhase + (TAU * dropHz) / p.rate) % TAU;
  const punchEnv = Math.exp(-t / p.punchSec);
  const punchRaw = Math.sin(st.punchPhase) * punchEnv;
  const punchSat = Math.tanh(p.driveGain * (punchRaw + 0.16 * punchRaw * punchRaw));
  const punchSig = stepDcBlock(st, punchSat, p.dcPole) * p.punchAmt * 0.88;

  // 3. Turbulent supersonic air tail sweeping from bright snap into warm body rumble.
  const tailCutoff = clamp(7200 * Math.exp(-u * 2.6) + 520, 360, 7800);
  const tailL = e.tailHpL(e.tailLpL(rawNoiseL, tailCutoff, 0.75), 130, 0.7071);
  const tailR = e.tailHpR(e.tailLpR(rawNoiseR, tailCutoff, 0.75), 130, 0.7071);
  const tailGain = st.tailEnv * p.tailAmt * 0.48;
  st.tailEnv *= p.tailDecay;

  const core = Math.tanh((nWave * 0.44 * p.crackAmt + punchSig + crackSig * 1.15) * 0.95) * 0.94;
  const crackBleed = crackSig * 0.22;
  const sideBias = p.spread * 0.45;
  const tailMono = 0.5 * (tailL + tailR) * tailGain;
  const tailSide = 0.5 * (tailL - tailR) * tailGain * (0.35 + sideBias);
  outLR[0] = Math.tanh((core + crackBleed * (1 + sideBias * 0.25) + tailMono + tailSide) * 0.94);
  outLR[1] = Math.tanh((core + crackBleed * (1 - sideBias * 0.25) + tailMono - tailSide) * 0.94);
};

/**
 * Nonlinear supersonic shockwave source: sub-millisecond Friedlander N-wave crack,
 * fast pitch-dropping saturated chest sub-punch, and turbulent blast air tail.
 */
export const createShockwave = (
  source: ShockwaveSource,
  rate: number,
  length: number,
  pitchShift: number,
  rand: () => number,
): ((i: number, outLR: Float64Array) => void) => {
  const engine: ShockwaveEngine = {
    source,
    p: {
      rate,
      invLen: 1 / Math.max(1, length - 1),
      pitchShift,
      riseSec: clamp(source.riseMs ?? 0.35, 0.1, 2.0) / 1000,
      posSec: clamp(source.durationMs ?? 4.5, 1.0, 30.0) / 1000,
      dcPole: 0.9965 ** (48000 / rate),
      pitchDropSec: (source.pitchDropMs ?? 8.5) / 1000,
      punchSec: (source.punchMs ?? 35) / 1000,
      punchAmt: clamp(source.punch ?? 0.85, 0, 1),
      crackAmt: clamp(source.crack ?? 0.85, 0, 1),
      tailAmt: clamp(source.tail ?? 0.55, 0, 1),
      driveGain: 1 + clamp(source.drive ?? 1.8, 0, 4) * 0.85,
      spread: clamp(source.stereoSpread ?? 0.35, 0, 1),
      crackDecay: Math.exp(-1 / (((source.crackMs ?? 17) / 1000) * rate)),
      tailDecay: Math.exp(-1 / (((source.tailMs ?? 95) / 1000) * rate)),
    },
    st: {
      punchPhase: 0,
      crackEnv: 1,
      tailEnv: 1,
      dcX: 0,
      dcY: 0,
    },
    crackHp: createSvf('highpass', rate),
    crackLp: createSvf('lowpass', rate),
    tailLpL: createSvf('lowpass', rate),
    tailLpR: createSvf('lowpass', rate),
    tailHpL: createSvf('highpass', rate),
    tailHpR: createSvf('highpass', rate),
    rand,
  };
  return (i, outLR) => sampleShockwaveFrame(engine, i, outLR);
};

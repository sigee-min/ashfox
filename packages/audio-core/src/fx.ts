import { clamp } from '@ashfox/internal-contracts';
import type { SoundVoice, VoiceFxItem } from './contract';
import { createOversampledStereoShaper, shelfCoeffs, stepBiquad, type BiquadCoeffs } from './dsp';
import { createVoiceExciter } from './exciter';
import { FX_BOUNDS } from './fxBounds';

type StereoFilter = (lr: Float64Array) => void;
interface BufferFx {
  readonly tailFrames: number;
  readonly frameWeight: number;
  readonly modulated: boolean;
  readonly apply: (buf: Float64Array, channels: 1 | 2, startFrame: number) => void;
}

const TAU = Math.PI * 2;
const CHORUS_PAN_L = [0.85, 0.5, 0.15];
const CHORUS_PAN_R = [0.15, 0.5, 0.85];
const SHIFT_TAP_OFFSET = 2;

// Repeat the phase update used on the full timeline to preserve its rounding.
const phaseAtFrame = (frame: number, increment: number, period: number, bias = 0): number => {
  let phase = 0;
  for (let i = 0; i < frame; i++) phase = (phase + increment + bias) % period;
  return phase;
};

const createStereoBiquad = (c: BiquadCoeffs): StereoFilter => {
  const sL = new Float64Array(4);
  const sR = new Float64Array(4);
  return (lr) => {
    lr[0] = stepBiquad(sL, c, lr[0]!);
    lr[1] = stepBiquad(sR, c, lr[1]!);
  };
};

const peakCoeffs = (hz: number, db: number, q: number, rate: number): BiquadCoeffs => {
  const amp = 10 ** (db / 40);
  const w0 = (TAU * clamp(hz, 20, rate * 0.45)) / rate;
  const cosW0 = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * clamp(q, 0.1, 18));
  const a0 = 1 + alpha / amp;
  return {
    b0: (1 + alpha * amp) / a0,
    b1: (-2 * cosW0) / a0,
    b2: (1 - alpha * amp) / a0,
    a1: (-2 * cosW0) / a0,
    a2: (1 - alpha / amp) / a0,
  };
};

const buildDrive = (drive: SoundVoice['drive'], rate: number): StereoFilter | null => {
  if (drive === undefined) return null;
  const amount = typeof drive === 'number' ? drive : drive.amount;
  if (amount <= 0) return null;
  const mode = typeof drive === 'number' ? 'tape' : drive.mode;
  const lpHi = Math.min(18200, rate * 0.38);
  const lpLo = Math.min(17600, rate * 0.37);
  if (mode === 'tube') {
    const g = 1 + amount * 0.9;
    const norm = 1 / Math.tanh(g);
    const dcAlpha = 1 - Math.exp((-TAU * 22) / rate);
    const dc = new Float64Array(2);
    return createOversampledStereoShaper(
      rate,
      lpHi,
      lpLo,
      (x) => Math.tanh(g * (x + 0.16 * x * x)) * norm,
      (lr) => {
        dc[0] = dc[0]! + dcAlpha * (lr[0]! - dc[0]!);
        dc[1] = dc[1]! + dcAlpha * (lr[1]! - dc[1]!);
        lr[0] = lr[0]! - dc[0]!;
        lr[1] = lr[1]! - dc[1]!;
      },
    );
  }
  if (mode === 'grit') {
    const g = 1 + amount * 1.4;
    const norm = 1 / Math.atan(g);
    return createOversampledStereoShaper(rate, lpHi, lpLo, (x) => {
      const u = clamp(g * x, -1, 1);
      return 0.55 * Math.atan(g * x) * norm + 0.45 * (1.5 * u - 0.5 * u * u * u);
    });
  }
  if (mode === 'fold') {
    const g = 1 + amount * 0.85;
    return createOversampledStereoShaper(rate, lpHi, lpLo, (x) =>
      Math.tanh(0.8 * Math.sin(g * x * Math.PI * 0.5) + 0.25 * Math.tanh(g * x)),
    );
  }
  const g = 1 + amount;
  const norm = 1 / Math.tanh(g);
  const bias = 0.08 * clamp(amount * 0.25, 0, 1);
  const biasOut = Math.tanh(bias);
  const hfAlpha = 1 - Math.exp((-TAU * clamp(14000 - amount * 1200, 4500, 18000)) / rate);
  const lp = new Float64Array(2);
  return createOversampledStereoShaper(
    rate,
    lpHi,
    lpLo,
    (x) => (Math.tanh(g * x + bias) - biasOut) * norm,
    (lr) => {
      lp[0] = lp[0]! + hfAlpha * (lr[0]! - lp[0]!);
      lp[1] = lp[1]! + hfAlpha * (lr[1]! - lp[1]!);
      lr[0] = lp[0]!;
      lr[1] = lp[1]!;
    },
  );
};

const readLinear = (buf: Float64Array, writeIdx: number, delaySamples: number): number => {
  const len = buf.length;
  const pos = writeIdx - delaySamples;
  const i0 = Math.floor(pos);
  const frac = pos - i0;
  const idx0 = ((i0 % len) + len) % len;
  return buf[idx0]! * (1 - frac) + buf[(idx0 + 1) % len]! * frac;
};

const writeDryWet = (
  buf: Float64Array,
  channels: 1 | 2,
  frameIdx: number,
  dryL: number,
  dryR: number,
  wetL: number,
  wetR: number,
  dryGain: number,
  wetGain: number,
): void => {
  if (channels === 1) buf[frameIdx] = dryGain * dryL + wetGain * 0.5 * (wetL + wetR);
  else {
    buf[frameIdx * 2] = dryGain * dryL + wetGain * wetL;
    buf[frameIdx * 2 + 1] = dryGain * dryR + wetGain * wetR;
  }
};

const stepAllPassChain = (
  state: Float64Array,
  input: number,
  lfoVal: number,
  rate: number,
): number => {
  const t = Math.tan((Math.PI * 260 * 12 ** (0.5 + 0.5 * lfoVal)) / rate);
  const coeff = (t - 1) / (t + 1);
  let x = input;
  for (let s = 0; s < state.length; s += 1) {
    const y = coeff * x + state[s]!;
    state[s] = x - coeff * y;
    x = y;
  }
  return x;
};

const readShifted = (buf: Float64Array, writeIdx: number, phase: number, win: number): number => {
  const pB = (phase + 0.5) % 1;
  return (
    (0.5 - 0.5 * Math.cos(TAU * phase)) *
      readLinear(buf, writeIdx, (1 - phase) * win + SHIFT_TAP_OFFSET) +
    (0.5 - 0.5 * Math.cos(TAU * pB)) * readLinear(buf, writeIdx, (1 - pB) * win + SHIFT_TAP_OFFSET)
  );
};

const createShimmerFx = (
  item: Extract<VoiceFxItem, { readonly kind: 'shimmer' }>,
  rate: number,
): BufferFx => {
  const mix = clamp(item.mix, ...FX_BOUNDS.mix);
  const fb = clamp(item.feedback ?? 0.45, ...FX_BOUNDS.shimmerFeedback);
  const speed = 2 ** (clamp(item.shiftSemitones ?? 12, ...FX_BOUNDS.shimmerShiftSemitones) / 12);
  const win = Math.max(256, Math.round(0.042 * rate));
  const tankFramesL = Math.max(16, Math.round(0.065 * rate));
  const tankFramesR = Math.max(16, Math.round(0.083 * rate));
  const dampAlpha = 1 - Math.exp((-TAU * 6500) / rate);
  return {
    tailFrames: fb === 0 ? win + SHIFT_TAP_OFFSET + Math.max(tankFramesL, tankFramesR) : Infinity,
    frameWeight: 4,
    modulated: true,
    apply(buf, channels, startFrame) {
      const shiftL = new Float64Array(win * 4),
        shiftR = new Float64Array(win * 4);
      const tankL = new Float64Array(tankFramesL),
        tankR = new Float64Array(tankFramesR);
      const idx = new Int32Array(3),
        lp = new Float64Array(2);
      const frames = buf.length / channels,
        phaseInc = (speed - 1) / win;
      idx[0] = startFrame % shiftL.length;
      idx[1] = startFrame % tankL.length;
      idx[2] = startFrame % tankR.length;
      let grainPhase = phaseAtFrame(startFrame, phaseInc, 1, 1);
      for (let i = 0; i < frames; i += 1) {
        const inL = buf[i * channels]!;
        const inR = channels === 2 ? buf[i * 2 + 1]! : inL;
        const tL = tankL[idx[1]!]!,
          tR = tankR[idx[2]!]!;
        lp[0] = lp[0]! + dampAlpha * (tL - lp[0]!);
        lp[1] = lp[1]! + dampAlpha * (tR - lp[1]!);
        shiftL[idx[0]!] = inL + lp[1]! * fb;
        shiftR[idx[0]!] = inR + lp[0]! * fb;
        tankL[idx[1]!] = readShifted(shiftL, idx[0]!, grainPhase, win);
        tankR[idx[2]!] = readShifted(shiftR, idx[0]!, grainPhase, win);
        writeDryWet(buf, channels, i, inL, inR, tL, tR, 1, mix);
        idx[0] = (idx[0]! + 1) % shiftL.length;
        idx[1] = (idx[1]! + 1) % tankL.length;
        idx[2] = (idx[2]! + 1) % tankR.length;
        grainPhase = (grainPhase + phaseInc + 1) % 1;
      }
    },
  };
};

const createDelayFx = (
  item: Extract<VoiceFxItem, { readonly kind: 'delay' }>,
  rate: number,
): BufferFx => {
  const mix = clamp(item.mix, ...FX_BOUNDS.mix);
  const delaySamp = Math.max(
    1,
    Math.round((clamp(item.timeMs, ...FX_BOUNDS.delayTimeMs) * rate) / 1000),
  );
  const fb = clamp(item.feedback ?? 0.35, ...FX_BOUNDS.delayFeedback);
  const dampAlpha =
    1 - Math.exp((-TAU * clamp(item.damping ?? 4800, ...FX_BOUNDS.delayDamping)) / rate);
  const pingPong = item.pingPong ?? false;
  return {
    tailFrames: fb === 0 ? delaySamp : Infinity,
    frameWeight: 2,
    modulated: false,
    apply(buf, channels, startFrame) {
      const lineL = new Float64Array(delaySamp);
      const lineR = new Float64Array(delaySamp);
      const frames = buf.length / channels;
      let idx = startFrame % delaySamp;
      let lpL = 0,
        lpR = 0;
      for (let i = 0; i < frames; i += 1) {
        const inL = buf[i * channels]!;
        const inR = channels === 2 ? buf[i * 2 + 1]! : inL;
        const tapL = lineL[idx]!;
        const tapR = lineR[idx]!;
        lpL += dampAlpha * (tapL - lpL);
        lpR += dampAlpha * (tapR - lpR);
        lineL[idx] = pingPong ? inL + 0.5 * inR + lpR * fb : inL + lpL * fb;
        lineR[idx] = pingPong ? lpL * fb : inR + lpR * fb;
        writeDryWet(buf, channels, i, inL, inR, tapL, tapR, 1, mix);
        idx = (idx + 1) % delaySamp;
      }
    },
  };
};

const buildFxNode = (item: VoiceFxItem, rate: number): BufferFx => {
  if (item.kind === 'shimmer') return createShimmerFx(item, rate);
  if (item.kind === 'delay') return createDelayFx(item, rate);
  const mix = clamp(item.mix, ...FX_BOUNDS.mix);
  if (item.kind === 'chorus') {
    const depthSamp = (clamp(item.depth ?? 0.5, ...FX_BOUNDS.chorusDepth) * 4.5 * rate) / 1000;
    const bases = [0.009 * rate, 0.014 * rate, 0.019 * rate];
    const bufLen = Math.ceil(0.03 * rate) + 4;
    const phaseInc = (TAU * clamp(item.rate ?? 0.65, ...FX_BOUNDS.modulationRate)) / rate;
    return {
      tailFrames: Math.ceil(bases[2]! + depthSamp),
      frameWeight: 2 * bases.length,
      modulated: true,
      apply(buf, channels, startFrame) {
        const ringL = new Float64Array(bufLen);
        const ringR = new Float64Array(bufLen);
        const frames = buf.length / channels;
        let writeIdx = startFrame % bufLen;
        let phase = phaseAtFrame(startFrame, phaseInc, TAU);
        for (let i = 0; i < frames; i += 1) {
          const inL = buf[i * channels]!;
          const inR = channels === 2 ? buf[i * 2 + 1]! : inL;
          ringL[writeIdx] = inL;
          ringR[writeIdx] = inR;
          let wetL = 0,
            wetR = 0;
          for (let t = 0; t < 3; t += 1) {
            const mod = Math.sin(phase + (t * TAU) / 3) * depthSamp;
            wetL += readLinear(ringL, writeIdx, bases[t]! + mod) * CHORUS_PAN_L[t]!;
            wetR += readLinear(ringR, writeIdx, bases[t]! - mod) * CHORUS_PAN_R[t]!;
          }
          writeDryWet(buf, channels, i, inL, inR, wetL * 0.66, wetR * 0.66, 1 - mix, mix);
          writeIdx = (writeIdx + 1) % bufLen;
          phase = (phase + phaseInc) % TAU;
        }
      },
    };
  }
  const phaseInc = (TAU * clamp(item.rate ?? 0.45, ...FX_BOUNDS.modulationRate)) / rate;
  const stages = clamp(Math.round(item.stages ?? 4), ...FX_BOUNDS.phaserStages);
  return {
    tailFrames: Infinity,
    frameWeight: 2 * stages,
    modulated: true,
    apply(buf, channels, startFrame) {
      const apL = new Float64Array(stages);
      const apR = new Float64Array(stages);
      const frames = buf.length / channels;
      let phase = phaseAtFrame(startFrame, phaseInc, TAU);
      let fbL = 0,
        fbR = 0;
      for (let i = 0; i < frames; i += 1) {
        const inL = buf[i * channels]!;
        const inR = channels === 2 ? buf[i * 2 + 1]! : inL;
        fbL = stepAllPassChain(apL, inL - 0.35 * fbL, Math.sin(phase), rate);
        fbR = stepAllPassChain(apR, inR - 0.35 * fbR, Math.cos(phase), rate);
        writeDryWet(buf, channels, i, inL, inR, fbL, fbR, 1 - mix, mix);
        phase = (phase + phaseInc) % TAU;
      }
    },
  };
};

/** Creates a deterministic per-voice Studio FX Rack: 3-band EQ, character drive, and stereo FX chain. */
export const createVoiceFxRack = (
  voice: Pick<SoundVoice, 'eq' | 'drive' | 'exciter' | 'fx'>,
  rate: number,
) => {
  const eqBands: StereoFilter[] = [];
  if (voice.eq?.low && voice.eq.low.db !== 0)
    eqBands.push(createStereoBiquad(shelfCoeffs('low', voice.eq.low.hz, voice.eq.low.db, rate)));
  if (voice.eq?.mid && voice.eq.mid.db !== 0)
    eqBands.push(
      createStereoBiquad(peakCoeffs(voice.eq.mid.hz, voice.eq.mid.db, voice.eq.mid.q ?? 1, rate)),
    );
  if (voice.eq?.high && voice.eq.high.db !== 0)
    eqBands.push(createStereoBiquad(shelfCoeffs('high', voice.eq.high.hz, voice.eq.high.db, rate)));
  const driveStage = buildDrive(voice.drive, rate);
  const exciterStage = createVoiceExciter(voice.exciter, rate);
  const fxChain = (voice.fx ?? [])
    .filter((item) => item.mix > 0)
    .map((item) => buildFxNode(item, rate));
  const applyEqAndDrive = (lr: Float64Array): void => {
    for (let b = 0; b < eqBands.length; b += 1) eqBands[b]!(lr);
    if (driveStage) driveStage(lr);
    if (exciterStage) exciterStage(lr);
  };
  const applyStereoFx = (buf: Float64Array, channels: 1 | 2, startFrame: number): void => {
    for (const node of fxChain) node.apply(buf, channels, startFrame);
  };
  return {
    applyEqAndDrive,
    tailFrames: fxChain.reduce((frames, node) => frames + node.tailFrames, 0),
    // Each active node traverses the entire clipped voice span. Modulated nodes
    // also replay the phase recurrence from frame zero, even for sparse events.
    bufferWork: (start: number, end: number): number =>
      fxChain.reduce(
        (work, node) => work + (end - start) * node.frameWeight + (node.modulated ? start : 0),
        0,
      ),
    applyStereoFx,
    applyAll(buf: Float64Array, channels: 1 | 2): void {
      if (eqBands.length > 0 || driveStage !== null || exciterStage !== null) {
        const lr = new Float64Array(2);
        const frames = buf.length / channels;
        for (let i = 0; i < frames; i += 1) {
          lr[0] = buf[i * channels]!;
          lr[1] = channels === 2 ? buf[i * 2 + 1]! : lr[0]!;
          applyEqAndDrive(lr);
          writeDryWet(buf, channels, i, 0, 0, lr[0]!, lr[1]!, 0, 1);
        }
      }
      applyStereoFx(buf, channels, 0);
    },
  };
};

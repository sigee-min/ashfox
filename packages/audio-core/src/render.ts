import { clamp } from '@ashfox/internal-contracts';
import type { MasterSpec, SoundRecipe, SoundVariant, SoundVoice } from './contract';
import { evaluate, frame } from './curve';
import { evaluateGain } from './envelope';
import { createStereoFilterBank, updateFilterCoeffs, type StereoFilterBank } from './filter';
import { createVoiceFxRack } from './fx';
import { applyMasterBus } from './master';
import {
  applyDuckEnvelope,
  computeDuckEnvelope,
  createPitchDrift,
  sampleCircularDrift,
} from './mod';
import { resolveDriftSeed } from './random';
import { readRecipe } from './read';
import { schedule, type Event } from './schedule';
import { createSourceSampler } from './sourceFactory';
import { applySpace } from './space';
import { fail } from './validate';

export const measure = (pcm: Float64Array, channels: 1 | 2 = 1) => {
  const frames = pcm.length / channels;
  let peak = 0;
  let sum = 0;
  let dc = 0;
  let maxAdjacentDelta = 0;
  let seamDelta = 0;
  for (let i = 0; i < pcm.length; i++) {
    const value = pcm[i]!;
    if (!Number.isFinite(value)) throw new Error('sound.nonfinite: non-finite PCM');
    peak = Math.max(peak, Math.abs(value));
    sum += value * value;
    dc += value;
  }
  for (let ch = 0; ch < channels; ch++) {
    seamDelta = Math.max(seamDelta, Math.abs(pcm[ch]! - pcm[(frames - 1) * channels + ch]!));
    for (let i = 1; i < frames; i++) {
      maxAdjacentDelta = Math.max(
        maxAdjacentDelta,
        Math.abs(pcm[i * channels + ch]! - pcm[(i - 1) * channels + ch]!),
      );
    }
  }
  return {
    peak,
    rms: Math.sqrt(sum / pcm.length),
    dc: dc / pcm.length,
    seamDelta,
    maxAdjacentDelta,
  };
};

const panGains = (pan: number, out: Float64Array): void => {
  if (pan === 0) {
    out[0] = 1;
    out[1] = 1;
    return;
  }
  const angle = ((clamp(pan, -1, 1) + 1) * Math.PI) / 4;
  out[0] = Math.SQRT2 * Math.cos(angle);
  out[1] = Math.SQRT2 * Math.sin(angle);
};

interface ControlCache {
  readonly panDynamic: boolean;
  readonly panLR: Float64Array;
  readonly hasEqOrDrive: boolean;
  readonly hasDrift: boolean;
  readonly gainIsScalar: boolean;
  readonly scalarGain: number;
  readonly driftSeed: number;
  driftVal: number;
  gainDrift: number;
  cutoffScale: number;
}

const createControlCache = (event: Event, channels: 1 | 2, driftSeed: number): ControlCache => {
  const { voice } = event;
  const panLR = new Float64Array([1, 1]);
  const panDynamic =
    channels === 2 && (typeof voice.pan === 'object' || voice.drift?.target === 'pan');
  if (channels === 2 && !panDynamic && typeof voice.pan === 'number') {
    panGains(voice.pan, panLR);
  }
  const gainIsScalar = typeof voice.gain === 'number';
  return {
    panDynamic,
    panLR,
    hasEqOrDrive:
      voice.eq !== undefined || voice.drive !== undefined || voice.exciter !== undefined,
    hasDrift: voice.drift !== undefined,
    gainIsScalar,
    scalarGain: gainIsScalar ? (voice.gain as number) * event.gain : event.gain,
    driftSeed,
    driftVal: 0,
    gainDrift: 1,
    cutoffScale: 1,
  };
};

const refreshControlBlock = (
  event: Event,
  i: number,
  invLen: number,
  rate: number,
  totalFrames: number,
  loopFrames: number | undefined,
  filters: StereoFilterBank,
  ctrl: ControlCache,
): void => {
  const { voice, start } = event;
  const u = i * invLen;
  if (ctrl.hasDrift && voice.drift) {
    const timelineSpan = Math.max(1, totalFrames - 1);
    ctrl.driftVal = sampleCircularDrift(
      rate,
      (start + i) / timelineSpan,
      totalFrames,
      voice.drift,
      ctrl.driftSeed,
      loopFrames,
    );
    if (voice.drift.target === 'cutoff') ctrl.cutoffScale = 2 ** ctrl.driftVal;
    else if (voice.drift.target === 'gain') ctrl.gainDrift = Math.max(0, 1 + ctrl.driftVal);
  }
  if (ctrl.panDynamic) {
    const basePan = voice.pan !== undefined ? evaluate(voice.pan, u) : 0;
    panGains(basePan + (voice.drift?.target === 'pan' ? ctrl.driftVal : 0), ctrl.panLR);
  }
  if (filters.anyDynamic) updateFilterCoeffs(voice, u, ctrl.cutoffScale, filters);
};

const applyFilterAndFxSample = (
  lr: Float64Array,
  filters: StereoFilterBank,
  fxRack: ReturnType<typeof createVoiceFxRack>,
  ctrl: ControlCache,
  channels: 1 | 2,
): void => {
  if (channels === 2) {
    lr[0] = lr[0]! * ctrl.panLR[0]!;
    lr[1] = lr[1]! * ctrl.panLR[1]!;
  }
  if (filters.hp) filters.hp.process(lr);
  if (filters.svf) filters.svf.process(lr);
  if (filters.lp) filters.lp.process(lr);
  if (ctrl.hasEqOrDrive) fxRack.applyEqAndDrive(lr);
};

const writeFrame = (
  voiceBuf: Float64Array,
  channels: 1 | 2,
  dst: number,
  lr: Float64Array,
  gain: number,
  path: string,
  localFrame: number,
): void => {
  const l = lr[0]! * gain;
  const r = lr[1]! * gain;
  if (!Number.isFinite(l) || !Number.isFinite(r)) {
    fail(path, `non-finite DSP sample at frame ${localFrame}`);
  }
  if (channels === 1) voiceBuf[dst] = voiceBuf[dst]! + 0.5 * (l + r);
  else {
    voiceBuf[dst * 2] = voiceBuf[dst * 2]! + l;
    voiceBuf[dst * 2 + 1] = voiceBuf[dst * 2 + 1]! + r;
  }
};

/**
 * Source sampler for one event. Pitch drift is a centred delay line, so the
 * source runs `latency` frames ahead of it: output frame i reads source frame
 * i (no fixed latency, the envelope attack stays on the transient).
 */
const createVoiceSampler = (
  event: Event,
  rate: number,
  channels: 1 | 2,
  ctrl: ControlCache,
): ReturnType<typeof createSourceSampler> => {
  const sampler = createSourceSampler(event, rate, channels);
  const { voice, frames: length } = event;
  if (voice.drift?.target !== 'pitch') return sampler;
  const drift = createPitchDrift(rate, voice.drift);
  const lead = Math.min(drift.latency, length);
  const lr = new Float64Array(2);
  for (let i = 0; i < lead; i++) {
    sampler(i, lr);
    drift.process(lr[0]!, lr[1]!, 0, lr);
  }
  return (i, out) => {
    if (i + lead < length) sampler(i + lead, out);
    else out.fill(0);
    drift.process(out[0]!, out[1]!, ctrl.driftVal, out);
  };
};

interface VoiceBuffer {
  readonly start: number;
  readonly pcm: Float64Array;
  readonly fx: ReturnType<typeof createVoiceFxRack> | undefined;
}

const allocateVoiceBuffers = (
  events: readonly Event[],
  channels: 1 | 2,
  rate: number,
  totalFrames: number,
): ReadonlyMap<string, VoiceBuffer> => {
  const spans = new Map<string, { start: number; end: number; voice: SoundVoice }>();
  for (const { voice, start, frames } of events) {
    const span = spans.get(voice.id);
    const end = start + frames;
    if (span) {
      span.start = Math.min(span.start, start);
      span.end = Math.max(span.end, end);
    } else {
      spans.set(voice.id, { start, end, voice });
    }
  }
  const buffers = new Map<string, VoiceBuffer>();
  for (const [id, { start, end, voice }] of spans) {
    const fx = voice.fx?.length ? createVoiceFxRack(voice, rate) : undefined;
    // Feedback tails can remain audible through the end of the recipe.
    const endWithTail = Math.min(totalFrames, end + (fx?.tailFrames ?? 0));
    buffers.set(id, { start, pcm: new Float64Array((endWithTail - start) * channels), fx });
  }
  return buffers;
};

const renderEventIntoVoice = (
  event: Event,
  rate: number,
  channels: 1 | 2,
  totalFrames: number,
  loopFrames: number | undefined,
  buffer: VoiceBuffer,
  driftSeed: number,
): void => {
  const { voice, frames: length, start } = event;
  const filters = createStereoFilterBank(voice, rate);
  const fxRack = createVoiceFxRack(voice, rate);
  const ctrl = createControlCache(event, channels, driftSeed);
  const sampler = createVoiceSampler(event, rate, channels, ctrl);
  const lr = new Float64Array(2);
  const invLen = 1 / Math.max(1, length - 1);
  const end = Math.min(length, totalFrames - start);
  const offset = start - buffer.start;

  for (let i = 0; i < end; i++) {
    if ((i & 15) === 0) {
      refreshControlBlock(event, i, invLen, rate, totalFrames, loopFrames, filters, ctrl);
    }
    sampler(i, lr);
    applyFilterAndFxSample(lr, filters, fxRack, ctrl, channels);
    const gain =
      (ctrl.gainIsScalar
        ? ctrl.scalarGain
        : evaluateGain(voice.gain, i, length, rate) * event.gain) * ctrl.gainDrift;
    writeFrame(buffer.pcm, channels, offset + i, lr, gain, event.path, i);
  }
};

const orderDuckVoices = (voices: readonly SoundVoice[]): readonly SoundVoice[] => {
  const byId = new Map(voices.map((v) => [v.id, v]));
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ordered: SoundVoice[] = [];
  const visit = (voice: SoundVoice): void => {
    if (visited.has(voice.id) || visiting.has(voice.id)) return;
    visiting.add(voice.id);
    if (voice.duck) {
      const trigger = byId.get(voice.duck.by);
      if (trigger) visit(trigger);
    }
    visiting.delete(voice.id);
    visited.add(voice.id);
    ordered.push(voice);
  };
  for (const voice of voices) visit(voice);
  return ordered;
};

const applyVoiceFxAndDucking = (
  voices: readonly SoundVoice[],
  voiceBuffers: ReadonlyMap<string, VoiceBuffer>,
  channels: 1 | 2,
  rate: number,
): void => {
  for (const { start, pcm, fx } of voiceBuffers.values()) {
    fx?.applyStereoFx(pcm, channels, start);
  }
  for (const voice of orderDuckVoices(voices)) {
    if (!voice.duck || voice.duck.amount === 0) continue;
    const target = voiceBuffers.get(voice.id);
    const trigger = voiceBuffers.get(voice.duck.by);
    if (!target || !trigger) continue;
    const start = Math.max(target.start, trigger.start);
    const end = target.start + target.pcm.length / channels;
    if (start >= end) continue;
    const env = computeDuckEnvelope(
      trigger.pcm,
      channels,
      rate,
      voice.duck.releaseMs,
      start - trigger.start,
      end - trigger.start,
    );
    applyDuckEnvelope(
      target.pcm.subarray((start - target.start) * channels),
      channels,
      env,
      voice.duck.amount,
    );
  }
};

const assertFiniteSamples = (pcm: Float64Array): void => {
  for (let i = 0; i < pcm.length; i++) {
    if (!Number.isFinite(pcm[i])) throw new Error('sound.nonfinite: non-finite PCM');
  }
};

export const renderValidatedRecipe = (recipe: SoundRecipe, variantId?: string): Float64Array => {
  const variant =
    variantId === undefined ? recipe.variants[0] : recipe.variants.find((v) => v.id === variantId);
  if (!variant) return fail('recipe.variants', 'renderer variant must be declared');
  const rate = recipe.sample_rate;
  const channels = recipe.channels ?? 1;
  const totalFrames = frame(recipe.duration);
  const loopFrames =
    recipe.playback.kind === 'loop'
      ? frame(recipe.playback.end) - frame(recipe.playback.start) - frame(recipe.playback.crossfade)
      : undefined;
  const events = [...schedule(recipe, variant)];
  const voiceBuffers = allocateVoiceBuffers(events, channels, rate, totalFrames);
  const driftSeeds = new Map(
    recipe.voices.map((v) => [v.id, resolveDriftSeed(recipe, variant, v)]),
  );
  for (const event of events) {
    renderEventIntoVoice(
      event,
      rate,
      channels,
      totalFrames,
      loopFrames,
      voiceBuffers.get(event.voice.id)!,
      driftSeeds.get(event.voice.id)!,
    );
  }
  applyVoiceFxAndDucking(recipe.voices, voiceBuffers, channels, rate);
  const result = new Float64Array(totalFrames * channels);
  for (const { start, pcm } of voiceBuffers.values()) {
    const offset = start * channels;
    for (let i = 0; i < pcm.length; i++) result[offset + i] = result[offset + i]! + pcm[i]!;
  }
  const spaced = applySpace(result, channels, rate, recipe.space);
  assertFiniteSamples(spaced);
  return spaced;
};

export const render = (
  input: SoundRecipe,
  variant: SoundVariant = input.variants[0],
): Float64Array => {
  const recipe = readRecipe(input);
  if (!recipe.variants.some((v) => v.id === variant.id && v.seed === variant.seed))
    fail('recipe.variants', 'renderer variant must be declared');
  return renderValidatedRecipe(recipe, variant.id);
};

/** Fails a mastered PCM that is silent or above the `peak` ceiling. */
export const checkMastered = (
  result: Float64Array,
  policy: MasterSpec,
  channels: 1 | 2,
): Float64Array => {
  const ceiling = 10 ** (policy.peakDb / 20);
  const stats = measure(result, channels);
  if (stats.rms < 1e-8)
    fail('recipe.output.gainDb', `silent output RMS ${stats.rms}; minimum 1e-8`);
  if (stats.peak > ceiling)
    fail(
      'recipe.output.gainDb',
      `peak ${stats.peak} exceeds ${ceiling}; lower gainDb below ${(policy.gainDb + 20 * Math.log10(ceiling / stats.peak)).toFixed(3)}`,
    );
  return result;
};

export const master = (
  pcm: Float64Array,
  policy: MasterSpec,
  channels: 1 | 2 = 1,
  rate = 48000,
  loop = false,
): Float64Array =>
  checkMastered(applyMasterBus(pcm, policy, channels, rate, loop), policy, channels);

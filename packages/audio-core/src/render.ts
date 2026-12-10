import { clamp } from '@ashfox/internal-contracts';
import type { MasterSpec, SoundRecipe, SoundVariant } from './contract';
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
}

interface VoicePlan {
  readonly events: readonly Event[];
  readonly start: number;
  readonly end: number;
  readonly fx: ReturnType<typeof createVoiceFxRack> | undefined;
}

const planVoiceBuffers = (
  events: Iterable<Event>,
  rate: number,
  totalFrames: number,
): ReadonlyMap<string, VoicePlan> => {
  const groups = new Map<string, Event[]>();
  for (const event of events) {
    const group = groups.get(event.voice.id);
    if (group) group.push(event);
    else groups.set(event.voice.id, [event]);
  }
  const plans = new Map<string, VoicePlan>();
  for (const [id, group] of groups) {
    const { fx } = group[0]!.voice;
    const rack = fx?.length ? createVoiceFxRack({ fx }, rate) : undefined;
    const start = Math.min(...group.map((event) => event.start));
    const dryEnd = Math.max(...group.map((event) => event.start + event.frames));
    const end = Math.min(totalFrames, dryEnd + (rack?.tailFrames ?? 0));
    plans.set(id, { start, end, events: group, fx: rack });
  }
  return plans;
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

const resolveVoiceDucking = (
  plan: VoicePlan,
  plans: ReadonlyMap<string, VoicePlan>,
  renderVoice: (id: string) => VoiceBuffer,
  channels: 1 | 2,
  rate: number,
) => {
  const duck = plan.events[0]!.voice.duck;
  if (!duck || duck.amount === 0) return undefined;
  const triggerPlan = plans.get(duck.by);
  if (!triggerPlan) return undefined;
  const start = Math.max(plan.start, triggerPlan.start);
  if (start >= plan.end) return undefined;
  const trigger = renderVoice(duck.by);
  const envelope = computeDuckEnvelope(
    trigger.pcm,
    channels,
    rate,
    duck.releaseMs,
    start - trigger.start,
    plan.end - trigger.start,
  );
  return { envelope, offset: (start - plan.start) * channels, amount: duck.amount };
};

const planVoiceStorage = (plans: ReadonlyMap<string, VoicePlan>, channels: 1 | 2) => {
  const triggerIds = new Set<string>();
  let scratchSamples = 0;
  for (const { start, end, events } of plans.values()) {
    scratchSamples = Math.max(scratchSamples, (end - start) * channels);
    const duck = events[0]!.voice.duck;
    if (duck && duck.amount > 0) triggerIds.add(duck.by);
  }
  return { scratchSamples, triggerIds };
};

const createVoiceRenderer = (
  plans: ReadonlyMap<string, VoicePlan>,
  driftSeeds: ReadonlyMap<string, number>,
  channels: 1 | 2,
  rate: number,
  totalFrames: number,
  loopFrames: number | undefined,
): ((id: string) => VoiceBuffer) => {
  const { scratchSamples, triggerIds } = planVoiceStorage(plans, channels);
  const scratch = new Float64Array(scratchSamples);
  const cached = new Map<string, VoiceBuffer>();
  // Cap retained trigger PCM at four output tracks. Uncached triggers can be rendered again.
  let cacheSamplesLeft = 4 * totalFrames * channels;

  const renderVoice = (id: string): VoiceBuffer => {
    const saved = cached.get(id);
    if (saved) return saved;
    const plan = plans.get(id)!;
    // Resolve the trigger before taking scratch space for this voice.
    const duck = resolveVoiceDucking(plan, plans, renderVoice, channels, rate);
    const { start, end, events, fx } = plan;
    const samples = (end - start) * channels;
    const retain = triggerIds.has(id) && samples <= cacheSamplesLeft;
    const pcm = retain ? new Float64Array(samples) : scratch.subarray(0, samples);
    if (!retain) pcm.fill(0);
    const buffer = { start, pcm };
    for (const event of events) {
      renderEventIntoVoice(
        event,
        rate,
        channels,
        totalFrames,
        loopFrames,
        buffer,
        driftSeeds.get(id)!,
      );
    }
    fx?.applyStereoFx(pcm, channels, start);
    if (duck) applyDuckEnvelope(pcm.subarray(duck.offset), channels, duck.envelope, duck.amount);
    if (retain) {
      cacheSamplesLeft -= samples;
      cached.set(id, buffer);
    }
    return buffer;
  };
  return renderVoice;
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
  const plans = planVoiceBuffers(schedule(recipe, variant), rate, totalFrames);
  const driftSeeds = new Map(
    recipe.voices.map((v) => [v.id, resolveDriftSeed(recipe, variant, v)]),
  );
  const renderVoice = createVoiceRenderer(
    plans,
    driftSeeds,
    channels,
    rate,
    totalFrames,
    loopFrames,
  );
  const result = new Float64Array(totalFrames * channels);
  for (const id of plans.keys()) {
    const { start, pcm } = renderVoice(id);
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
  const target = policy.targetLufs;
  const scope = target === undefined ? 'recipe.output.gainDb' : 'recipe.output.targetLufs';
  if (stats.rms < 1e-8) fail(scope, `silent output RMS ${stats.rms}; minimum 1e-8`);
  if (stats.peak > ceiling) {
    const detail =
      target === undefined
        ? `lower gainDb below ${(policy.gainDb + 20 * Math.log10(ceiling / stats.peak)).toFixed(3)}`
        : `target ${target} LUFS exceeds the peak ceiling; lower \`target\` or enable \`limit\``;
    fail(scope, `peak ${stats.peak} exceeds ${ceiling}; ${detail}`);
  }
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

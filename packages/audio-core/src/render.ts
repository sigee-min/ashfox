import { clamp } from '@ashfox/internal-contracts';
import { createBody } from './body';
import { createChirp } from './chirp';
import type { MasterSpec, SoundRecipe, SoundVariant } from './contract';
import { evaluate, frame } from './curve';
import { LAYERS, type Layer } from './effectSchema';
import { evaluateGain } from './envelope';
import { createStereoFilterBank, updateFilterCoeffs } from './filter';
import { createFm } from './fm';
import { createVoiceFxRack } from './fx';
import { createGranular } from './granular';
import { bakeLoop } from './loop';
import { encodeWav } from './wav';
import { applyMasterBus } from './master';
import { createMaterial } from './material';
import {
  applyDuckEnvelope,
  computeDuckEnvelope,
  createPitchDrift,
  sampleCircularDrift,
} from './mod';
import { createNoise } from './noise';
import { createOsc } from './osc';
import { createParticles, type ImpulseStats } from './particles';
import { createVoicePassResolver, planVoiceBuffers, type VoicePlan } from './plan';
import { random, resolveDriftSeed } from './random';
import { readRecipe } from './read';
import { schedule, type Event } from './schedule';
import { createShockwave } from './shockwave';
import { applySpace } from './space';
import { fail } from './validate';
import { createVoice } from './voice';
import { createWaveguide } from './waveguide';
import { createWhoosh } from './whoosh';

export const measure = (pcm: Float64Array, channels: 1 | 2 = 1) => {
  const frames = pcm.length / channels;
  let peak = 0,
    sum = 0,
    dc = 0,
    maxAdjacentDelta = 0,
    seamDelta = 0;
  for (let i = 0; i < pcm.length; i++) {
    const value = pcm[i]!;
    if (!Number.isFinite(value)) throw new Error('sound.nonfinite: non-finite PCM');
    peak = Math.max(peak, Math.abs(value));
    sum += value * value;
    dc += value;
  }
  for (let ch = 0; ch < channels; ch++) {
    seamDelta = Math.max(seamDelta, Math.abs(pcm[ch]! - pcm[(frames - 1) * channels + ch]!));
    for (let i = 1; i < frames; i++)
      maxAdjacentDelta = Math.max(
        maxAdjacentDelta,
        Math.abs(pcm[i * channels + ch]! - pcm[(i - 1) * channels + ch]!),
      );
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
    out[0] = out[1] = 1;
    return;
  }
  const angle = ((clamp(pan, -1, 1) + 1) * Math.PI) / 4;
  out[0] = Math.SQRT2 * Math.cos(angle);
  out[1] = Math.SQRT2 * Math.sin(angle);
};

const writeFrame = (
  pcm: Float64Array,
  channels: 1 | 2,
  dst: number,
  lr: Float64Array,
  gain: number,
  path: string,
  localFrame: number,
): void => {
  const l = lr[0]! * gain;
  const r = lr[1]! * gain;
  if (!Number.isFinite(l) || !Number.isFinite(r))
    fail(path, `non-finite DSP sample at frame ${localFrame}`);
  if (channels === 1) pcm[dst] = pcm[dst]! + 0.5 * (l + r);
  else {
    pcm[dst * 2] = pcm[dst * 2]! + l;
    pcm[dst * 2 + 1] = pcm[dst * 2 + 1]! + r;
  }
};

const createVoiceSampler = (
  event: Event,
  rate: number,
  channels: 1 | 2,
  getDrift: () => number,
  impulses: ImpulseStats,
): ((i: number, outLR: Float64Array) => void) => {
  const { voice, frames: length, pitch } = event;
  const { source } = voice;
  const invLen = 1 / Math.max(1, length - 1);
  const bipolar = (domain: 'noise' | 'breath' | 'jitter' | 'trill-phase') => {
    const r = event.stream(domain);
    return () => r() * 2 - 1;
  };
  let baseSampler: (i: number, outLR: Float64Array) => void;
  switch (source.kind) {
    case 'osc': {
      const osc = createOsc(source, rate, pitch);
      baseSampler = (i, outLR) => osc(i * invLen, outLR);
      break;
    }
    case 'fm':
      baseSampler = createFm(source, length, pitch);
      break;
    case 'vocal': {
      const vocal = createVoice(source, rate, pitch, bipolar('jitter'), bipolar('breath'));
      baseSampler = (i, outLR) => vocal(i * invLen, outLR);
      break;
    }
    case 'chirp': {
      const chirp = createChirp(
        source,
        rate,
        pitch,
        bipolar('jitter'),
        bipolar('breath'),
        bipolar('trill-phase'),
      );
      baseSampler = (i, outLR) => chirp(i / rate, i * invLen, outLR);
      break;
    }
    case 'material':
      baseSampler = createMaterial(source, length, pitch, event.stream('excitation'));
      break;
    case 'granular':
      baseSampler = createGranular(
        source,
        rate,
        length,
        pitch,
        event.stream('grain'),
        event.stream('turbulence'),
      );
      break;
    case 'whoosh':
      baseSampler = createWhoosh(source, rate, length, pitch, event.stream('vortex'));
      break;
    case 'waveguide':
      baseSampler = createWaveguide(source, rate, length, pitch, event.stream('excitation'));
      break;
    case 'noise': {
      const noiseL = event.stream('noise');
      const noiseR =
        channels === 2
          ? random((Math.floor(noiseL() * 0xffffffff) ^ 0x9e3779b9) >>> 0 || 1)
          : undefined;
      const noise = createNoise(source, noiseL, noiseR);
      baseSampler = (_i, outLR) => noise(outLR);
      break;
    }
    case 'shockwave':
      baseSampler = createShockwave(source, rate, length, pitch, event.stream('noise'));
      break;
    case 'particles':
      baseSampler = createParticles(source, rate, length, pitch, event.stream('grain'), impulses);
      break;
  }
  if (voice.drift?.target !== 'pitch') return baseSampler;
  const drift = createPitchDrift(rate, voice.drift);
  const lead = Math.min(drift.latency, length);
  const pre = new Float64Array(2);
  for (let i = 0; i < lead; i++) {
    baseSampler(i, pre);
    drift.process(pre[0]!, pre[1]!, 0, pre);
  }
  return (i, out) => {
    if (i + lead < length) baseSampler(i + lead, out);
    else out.fill(0);
    drift.process(out[0]!, out[1]!, getDrift(), out);
  };
};

interface Preview {
  readonly variant: string;
  readonly capture: (
    stems: readonly { layer: Layer; wav: Uint8Array; startFrame: number | null; gain: number }[],
    maxSumError: number,
  ) => void;
}

const captureLayers = (
  recipe: SoundRecipe,
  layers: Map<Layer, Float64Array>,
  bus: Float64Array,
  preview: Preview,
) => {
  const channels = recipe.channels ?? 2;
  const [a, b, c] = LAYERS.map((layer) => layers.get(layer)!);
  let maxSumError = 0;
  for (let i = 0; i < bus.length; i++) {
    const error = Math.abs(a![i]! + b![i]! + c![i]! - bus[i]!);
    maxSumError = Math.max(maxSumError, error);
  }
  // At most six contributions, regrouped in Float64 before any PCM16 rounding.
  if (!(maxSumError <= 1e-10)) fail('recipe.sfx', 'layer sum differs from shared bus');
  const baked = LAYERS.map((layer) => {
    const sequence = recipe.sequences.find((s) => s.layer === layer);
    const pcm = bakeLoop(layers.get(layer)!, recipe.playback, channels, bus);
    return { layer, pcm, startFrame: sequence ? frame(sequence.start) : null };
  });
  // Preserve relative levels for pre-master peaks outside PCM16 headroom.
  const gain = 1 / Math.max(1, ...baked.map(({ pcm }) => measure(pcm, channels).peak));
  preview.capture(
    baked.map(({ layer, pcm, startFrame }) => {
      if (gain < 1) for (let i = 0; i < pcm.length; i++) pcm[i] = pcm[i]! * gain;
      return { layer, startFrame, gain, wav: encodeWav(pcm, recipe.sample_rate, channels) };
    }),
    maxSumError,
  );
};

const accumulate = (target: Float64Array, source: Float64Array, offset = 0) => {
  for (let i = 0; i < source.length; i++) target[offset + i] = target[offset + i]! + source[i]!;
};

interface VoiceBuffer {
  readonly parts?: ReadonlyMap<Layer, Float64Array>;
  readonly start: number;
  readonly pcm: Float64Array;
}

const applySampleFilters = (
  lr: Float64Array,
  filters: ReturnType<typeof createStereoFilterBank>,
  fxRack: ReturnType<typeof createVoiceFxRack>,
  panLR: Float64Array,
  channels: 1 | 2,
  hasEqOrDrive: boolean,
): void => {
  if (channels === 2) {
    lr[0] = lr[0]! * panLR[0]!;
    lr[1] = lr[1]! * panLR[1]!;
  }
  if (filters.hp) filters.hp.process(lr);
  if (filters.svf) filters.svf.process(lr);
  if (filters.lp) filters.lp.process(lr);
  if (hasEqOrDrive) fxRack.applyEqAndDrive(lr);
};

const renderEventIntoVoice = (
  event: Event,
  rate: number,
  channels: 1 | 2,
  totalFrames: number,
  loopFrames: number | undefined,
  buffer: VoiceBuffer,
  driftSeed: number,
  impulses: ImpulseStats,
): void => {
  const { voice, frames: length, start } = event;
  const filters = createStereoFilterBank(voice, rate);
  const fxRack = createVoiceFxRack(voice, rate);
  const panLR = new Float64Array([1, 1]);
  const panDynamic =
    channels === 2 && (typeof voice.pan === 'object' || voice.drift?.target === 'pan');
  if (channels === 2 && !panDynamic && typeof voice.pan === 'number') panGains(voice.pan, panLR);
  const hasEqOrDrive =
    voice.eq !== undefined || voice.drive !== undefined || voice.exciter !== undefined;
  const excitation = voice.excitation ?? 1;
  let driftVal = 0,
    gainDrift = 1,
    cutoffScale = 1;
  const sampler = createVoiceSampler(event, rate, channels, () => driftVal, impulses);
  const lr = new Float64Array(2);
  const invLen = 1 / Math.max(1, length - 1);
  const body = voice.body && createBody(voice.body, rate);
  const support = length + (voice.body?.left.length ?? 1) - 1;
  const end = Math.min(support, totalFrames - start);
  const offset = start - buffer.start;
  const timelineSpan = Math.max(1, totalFrames - 1);

  const updateControls = (i: number) => {
    const u = i * invLen;
    if (voice.drift) {
      driftVal = sampleCircularDrift(
        rate,
        (start + i) / timelineSpan,
        totalFrames,
        voice.drift,
        driftSeed,
        loopFrames,
      );
      if (voice.drift.target === 'cutoff') cutoffScale = 2 ** driftVal;
      else if (voice.drift.target === 'gain') gainDrift = Math.max(0, 1 + driftVal);
    }
    if (panDynamic) {
      const basePan = voice.pan !== undefined ? evaluate(voice.pan, u) : 0;
      panGains(basePan + (voice.drift?.target === 'pan' ? driftVal : 0), panLR);
    }
    if (filters.anyDynamic) updateFilterCoeffs(voice, u, cutoffScale, filters);
  };
  for (let i = 0; i < end; i++) {
    if (i < length) {
      if ((i & 15) === 0) updateControls(i);
      sampler(i, lr);
      const input = evaluate(excitation, i * invLen);
      lr[0] = lr[0]! * input;
      lr[1] = lr[1]! * input;
      applySampleFilters(lr, filters, fxRack, panLR, channels, hasEqOrDrive);
    } else lr.fill(0);
    body?.(lr);
    const gain = evaluateGain(voice.gain, i, support, rate) * event.gain * gainDrift;
    writeFrame(buffer.pcm, channels, offset + i, lr, gain, event.path, i);
  }
};

const voiceDucking = (
  plan: VoicePlan,
  trigger: VoiceBuffer | undefined,
  channels: 1 | 2,
  rate: number,
) => {
  const duck = plan.events[0]!.voice.duck;
  if (!duck || !trigger) return;
  const start = Math.max(plan.start, trigger.start);
  return {
    envelope: computeDuckEnvelope(
      trigger.pcm,
      channels,
      rate,
      duck.releaseMs,
      start - trigger.start,
      plan.end - trigger.start,
    ),
    offset: (start - plan.start) * channels,
    amount: duck.amount,
  };
};

const renderVoiceEvents = (
  events: VoicePlan['events'],
  pcm: Float64Array,
  capture: Preview | undefined,
  renderEvent: (event: Event, part: Float64Array) => void,
) => {
  // An accent voice may be shared by several layers. Synthesize each event once,
  // preserving the production sum and the same linear rack and duck envelope for its parts.
  const parts =
    capture && events.some((e) => e.layer !== events[0]!.layer)
      ? new Map<Layer, Float64Array>()
      : undefined;
  for (const event of events) {
    const part = parts ? new Float64Array(pcm.length) : pcm;
    renderEvent(event, part);
    if (parts) {
      accumulate(pcm, part);
      const prior = parts.get(event.layer!);
      if (prior) accumulate(prior, part);
      else parts.set(event.layer!, part);
    }
  }
  return parts;
};

export const renderValidatedRecipe = (
  recipe: SoundRecipe,
  variantId?: string,
  impulses: ImpulseStats = { peak: 0, overflow: 0 },
  capture?: Preview,
): Float64Array => {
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
  const plans: ReadonlyMap<string, VoicePlan> = planVoiceBuffers(
    schedule(recipe, variant),
    rate,
    totalFrames,
  );
  const driftSeeds = new Map(
    recipe.voices.map((v) => [v.id, resolveDriftSeed(recipe, variant, v)]),
  );
  const scratch = new Float64Array(
    Math.max(0, ...Array.from(plans.values(), ({ start, end }) => (end - start) * channels)),
  );
  const renderVoice = createVoicePassResolver<VoiceBuffer>(
    plans,
    totalFrames,
    (plan, trigger, retain) => {
      // Compute the envelope before overwriting the trigger's potentially shared scratch.
      const duckInfo = voiceDucking(plan, trigger, channels, rate);
      const { start, end, events, fx } = plan;
      const samples = (end - start) * channels;
      const pcm = retain ? new Float64Array(samples) : scratch.subarray(0, samples);
      if (!retain) pcm.fill(0);
      const parts = renderVoiceEvents(events, pcm, capture, (event, part) => {
        renderEventIntoVoice(
          event,
          rate,
          channels,
          totalFrames,
          loopFrames,
          { start, pcm: part },
          driftSeeds.get(event.voice.id)!,
          impulses,
        );
      });
      const process = (pcm: Float64Array) => {
        fx?.applyStereoFx(pcm, channels, start);
        if (duckInfo)
          applyDuckEnvelope(
            pcm.subarray(duckInfo.offset),
            channels,
            duckInfo.envelope,
            duckInfo.amount,
          );
      };
      process(pcm);
      parts?.forEach(process);
      return { start, pcm, parts };
    },
  );
  const result = new Float64Array(totalFrames * channels);
  const layers =
    capture && new Map(LAYERS.map((layer) => [layer, new Float64Array(result.length)]));
  for (const [id, plan] of plans) {
    const { start, pcm, parts } = renderVoice(id);
    const offset = start * channels;
    accumulate(result, pcm, offset);
    if (layers) {
      if (parts) parts.forEach((part, layer) => accumulate(layers.get(layer)!, part, offset));
      else accumulate(layers.get(plan.events[0]!.layer!)!, pcm, offset);
    }
  }
  if (layers && capture) captureLayers(recipe, layers, result, capture);
  const spaced = applySpace(result, channels, rate, recipe.space);
  for (let i = 0; i < spaced.length; i++)
    if (!Number.isFinite(spaced[i])) throw new Error('sound.nonfinite: non-finite PCM');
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

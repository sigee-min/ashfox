import assert from 'node:assert/strict';
import type { SoundRecipe, SoundVoice } from '../../src/contract';
import { render } from '../../src/render';
import { envelope, fixture } from './fixture';

const RATE = 48000;
const noiseVoice = (id: string, settings: Partial<SoundVoice> = {}): SoundVoice => ({
  id,
  source: { kind: 'noise', color: 'white' },
  gain: envelope(0.3),
  ...settings,
});

const sparseVoices = Array.from({ length: 16 }, (_, i) => noiseVoice(`voice_${i}`));
const sparseRecipe: SoundRecipe = {
  ...fixture(),
  duration: 30,
  channels: 2,
  voices: sparseVoices,
  sequences: [
    {
      id: 'sparse',
      start: 0,
      steps: sparseVoices.map((voice, i) => ({
        id: voice.id,
        voice: voice.id,
        at: i === 15 ? 29.98 : i + 0.25,
        duration: 0.02,
      })),
    },
  ],
};

// Count PCM allocations directly so the test does not depend on RSS or the GC.
const renderWithAllocations = (recipe: SoundRecipe, minimumSamples: number) => {
  const Float64 = globalThis.Float64Array;
  const allocations: number[] = [];
  globalThis.Float64Array = new Proxy(Float64, {
    construct(target, args) {
      const pcm = Reflect.construct(target, args) as Float64Array;
      if (pcm.length >= minimumSamples) allocations.push(pcm.length);
      return pcm;
    },
  });
  try {
    return { pcm: render(recipe), allocations };
  } finally {
    globalThis.Float64Array = Float64;
  }
};

const eventSamples = 0.02 * RATE * 2;
const outputSamples = 30 * RATE * 2;
const sampleAt = (pcm: Float64Array, time: number) => pcm[Math.round(time * RATE) * 2];

const sparse = renderWithAllocations(sparseRecipe, eventSamples);
assert.deepEqual(sparse.allocations, [eventSamples, outputSamples]);
assert.equal(sparse.pcm.length, outputSamples);
assert.equal(sampleAt(sparse.pcm, 0), 0);
assert.notEqual(sampleAt(sparse.pcm, 0.26), 0);
assert.notEqual(sampleAt(sparse.pcm, 29.99), 0);

const shimmer = { kind: 'shimmer', mix: 0.6, feedback: 0, shiftSemitones: 7 } as const;
const startSteps = sparseRecipe.sequences[0]!.steps.map((step) => ({ ...step, at: 0 }));
const shimmerVoiceSamples = (0.02 * RATE + Math.round(0.125 * RATE) + 2) * 2;
const shimmerOnly = renderWithAllocations(
  {
    ...sparseRecipe,
    voices: sparseVoices.map((voice) => ({ ...voice, fx: [shimmer] })),
    sequences: [{ id: 'sparse', start: 0, steps: startSteps }],
  },
  shimmerVoiceSamples,
);
assert.deepEqual(shimmerOnly.allocations, [shimmerVoiceSamples, outputSamples]);
assert.notEqual(sampleAt(shimmerOnly.pcm, 0.11), 0);
assert.equal(sampleAt(shimmerOnly.pcm, 0.15), 0);

const feedbackDelay = { kind: 'delay', mix: 0.5, timeMs: 17, feedback: 0.7 } as const;
const feedback = renderWithAllocations(
  {
    ...sparseRecipe,
    voices: sparseVoices.map((voice) => ({ ...voice, fx: [feedbackDelay] })),
    sequences: [{ id: 'sparse', start: 0, steps: startSteps }],
  },
  eventSamples,
);
assert.deepEqual(feedback.allocations, [outputSamples, outputSamples]);
assert.notEqual(sampleAt(feedback.pcm, 29.99), 0);

// Demand six overlapping triggers, exceeding the four-track cache.
const chain = Array.from({ length: 7 }, (_, i) =>
  noiseVoice(`chain_${i}`, {
    fx: [feedbackDelay],
    ...(i > 0 ? { duck: { by: `chain_${i - 1}`, amount: 0.8, releaseMs: 130 } } : {}),
  }),
);
const chainSequence = {
  id: 'chain',
  start: 0,
  steps: [...chain].reverse().map((voice, i) => ({
    id: `step_${i}`,
    voice: voice.id,
    at: i * 0.01,
    duration: 0.02,
  })),
};
const { allocations: chainAllocations } = renderWithAllocations(
  { ...fixture(), channels: 2, voices: chain, sequences: [chainSequence] },
  1.8 * RATE,
);
assert.equal(chainAllocations.length, 6);
assert.ok(chainAllocations.reduce((total, samples) => total + samples, 0) <= 6 * 2 * RATE);

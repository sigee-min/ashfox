import assert from 'node:assert/strict';
import type { SoundRecipe, SoundVoice } from '../../src/contract';
import { createVoiceFxRack } from '../../src/fx';
import { applyDuckEnvelope, computeDuckEnvelope } from '../../src/mod';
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

const distant = renderWithAllocations(
  {
    ...sparseRecipe,
    sequences: [
      {
        id: 'sparse',
        start: 0,
        steps: [
          ...startSteps,
          ...startSteps.map((step) => ({ ...step, id: `late_${step.id}`, at: 29.98 })),
        ],
      },
    ],
  },
  eventSamples,
);
assert.deepEqual(distant.allocations, [outputSamples, outputSamples]);
assert.notEqual(sampleAt(distant.pcm, 0.01), 0);
assert.equal(sampleAt(distant.pcm, 15), 0);
assert.notEqual(sampleAt(distant.pcm, 29.99), 0);

const lead = noiseVoice('lead', {
  fx: [
    { kind: 'phaser', mix: 0.4, rate: 0.71 },
    { kind: 'shimmer', mix: 0.3, shiftSemitones: 7 },
    { kind: 'delay', mix: 0.2, timeMs: 53, feedback: 0.6, pingPong: true },
  ],
  drift: { target: 'gain', depth: 0.15 },
});
const short = noiseVoice('short', {
  fx: [
    { kind: 'chorus', mix: 0.4, depth: 0.71 },
    shimmer,
    { kind: 'delay', mix: 0.3, timeMs: 29, feedback: 0 },
  ],
  duck: { by: lead.id, amount: 0.8, releaseMs: 87 },
});
const pulse = noiseVoice('pulse', { duck: { by: short.id, amount: 0.6, releaseMs: 130 } });
const late = noiseVoice('late', { duck: { by: pulse.id, amount: 0.9, releaseMs: 120 } });
const sequence = {
  id: 'phrase',
  start: 0,
  steps: [
    { id: 'a_short', voice: short.id, at: 0.27, duration: 0.08 },
    { id: 'b_lead', voice: lead.id, at: 0.15, duration: 0.12 },
    { id: 'c_pulse', voice: pulse.id, at: 0.29, duration: 0.12 },
    { id: 'd_late', voice: late.id, at: 0.81, duration: 0.19 },
    { id: 'e_short', voice: short.id, at: 0.23, duration: 0.08 },
    { id: 'f_short', voice: short.id, at: 0.53, duration: 0.06, gain: 2 },
  ],
};

const assertFullTimelineMix = (
  recipe: SoundRecipe,
  mixOrder: readonly SoundVoice[],
  duckOrder: readonly SoundVoice[],
): void => {
  const channels = recipe.channels ?? 1;
  const frames = recipe.duration * RATE;
  const sequence = recipe.sequences[0]!;
  for (const variant of recipe.variants) {
    const tracks = new Map(
      mixOrder.map(({ fx, duck: _duck, ...voice }) => {
        const steps = sequence.steps.filter((step) => step.voice === voice.id);
        const pcm = render(
          { ...recipe, voices: [voice], sequences: [{ ...sequence, steps }] },
          variant,
        );
        createVoiceFxRack({ ...voice, fx }, RATE).applyStereoFx(pcm, channels, 0);
        return [voice.id, pcm] as const;
      }),
    );
    for (const { id, duck } of duckOrder) {
      const trigger = tracks.get(duck!.by)!;
      const envelope = computeDuckEnvelope(trigger, channels, RATE, duck!.releaseMs, 0, frames);
      applyDuckEnvelope(tracks.get(id)!, channels, envelope, duck!.amount);
    }
    const expected = new Float64Array(frames * channels);
    for (const track of tracks.values()) {
      for (let i = 0; i < expected.length; i++) expected[i] = expected[i]! + track[i]!;
    }
    assert.deepEqual(render(recipe, variant), expected);
  }
};

for (const channels of [1, 2] as const) {
  assertFullTimelineMix(
    { ...fixture(), channels, voices: [late, pulse, short, lead], sequences: [sequence] },
    [short, lead, pulse, late],
    [short, pulse, late],
  );
}

// Demand six overlapping triggers, exceeding the four-track cache in either channel layout.
const chain = Array.from({ length: 7 }, (_, i) =>
  noiseVoice(`chain_${i}`, {
    fx: [feedbackDelay],
    ...(i > 0 ? { duck: { by: `chain_${i - 1}`, amount: 0.8, releaseMs: 130 } } : {}),
  }),
);
const chainMixOrder = [...chain].reverse();
const chainSequence = {
  id: 'chain',
  start: 0,
  steps: chainMixOrder.map((voice, i) => ({
    id: `step_${i}`,
    voice: voice.id,
    at: i * 0.01,
    duration: 0.02,
  })),
};
for (const channels of [1, 2] as const) {
  assertFullTimelineMix(
    { ...fixture(), channels, voices: chain, sequences: [chainSequence] },
    chainMixOrder,
    chain.slice(1),
  );
}

const chainStereo: SoundRecipe = {
  ...fixture(),
  channels: 2,
  voices: chain,
  sequences: [chainSequence],
};
const { allocations: chainAllocations } = renderWithAllocations(chainStereo, 1.8 * RATE);
assert.equal(chainAllocations.length, 6);
assert.ok(chainAllocations.reduce((total, samples) => total + samples, 0) <= 6 * 2 * RATE);

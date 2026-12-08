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
const assertSparseAllocations = (): void => {
  const Float64 = globalThis.Float64Array;
  const voiceSamples = 960 * 2;
  const allocations: number[] = [];
  globalThis.Float64Array = new Proxy(Float64, {
    construct(target, args) {
      const pcm = Reflect.construct(target, args) as Float64Array;
      if (pcm.length >= voiceSamples) allocations.push(pcm.length);
      return pcm;
    },
  });
  let pcm: Float64Array;
  try {
    pcm = render(sparseRecipe);
  } finally {
    globalThis.Float64Array = Float64;
  }
  assert.equal(pcm.length, 30 * RATE * 2);
  assert.deepEqual(allocations, [...sparseVoices.map(() => voiceSamples), pcm.length]);
  assert.equal(pcm[0], 0);
  assert.ok(pcm[0.26 * RATE * 2] !== 0);
  assert.ok(pcm[29.99 * RATE * 2] !== 0);
};

assertSparseAllocations();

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

for (const channels of [1, 2] as const) {
  const recipe: SoundRecipe = {
    ...fixture(),
    channels,
    voices: [late, pulse, short, lead],
    sequences: [sequence],
  };
  for (const variant of recipe.variants) {
    const mixOrder = [short, lead, pulse, late];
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
    for (const { id, duck } of [short, pulse, late]) {
      const trigger = tracks.get(duck!.by)!;
      const envelope = computeDuckEnvelope(trigger, channels, RATE, duck!.releaseMs, 0, RATE);
      applyDuckEnvelope(tracks.get(id)!, channels, envelope, duck!.amount);
    }
    const expected = new Float64Array(RATE * channels);
    for (const track of tracks.values()) {
      for (let i = 0; i < expected.length; i++) expected[i] = expected[i]! + track[i]!;
    }
    assert.deepEqual(render(recipe, variant), expected);
  }
}

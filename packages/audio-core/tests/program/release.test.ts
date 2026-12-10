import assert from 'node:assert/strict';
import { compileSoundRecipe, decodeCanonicalPcm16Samples, SoundError } from '../../src';
import type { SoundRecipe } from '../../src/contract';
import { measure, renderValidatedRecipe } from '../../src/render';
import { resolveDriftSeed } from '../../src/random';
import { sampleCircularDrift } from '../../src/mod';
import { measureLufs } from '../../src/loudness';
import { fixture } from './fixture';

// #R5-23: a one-shot whose reverb tail is cut by `duration` ends on a
// bounded fade to digital zero instead of a hard cut.
const sustained: SoundRecipe = {
  ...fixture(),
  duration: 0.6,
  space: { preset: 'stone_hall', mix: 0.6, decay: 3 },
  sequences: [
    {
      ...fixture().sequences[0]!,
      steps: [{ ...fixture().sequences[0]!.steps[0]!, duration: 0.5 }],
    },
  ],
};
const unfaded = renderValidatedRecipe(sustained);
assert.ok(
  Math.abs(unfaded[unfaded.length - 1]!) > 1e-3,
  'fixture must have a live reverb tail at the cut',
);
for (const product of compileSoundRecipe(sustained)) {
  const { pcm } = decodeCanonicalPcm16Samples(product.wav);
  assert.equal(pcm[pcm.length - 1], 0, 'one-shot must end on zero');
  const last = measure(pcm.subarray(pcm.length - 48)).peak;
  const body = measure(pcm.subarray(0, pcm.length - 960)).peak;
  assert.ok(last < body * 0.02, `final 1 ms ${last} must be faded against body ${body}`);
  assert.ok(Math.abs(pcm[pcm.length - 961]!) > 0, 'fade is bounded to the last 20 ms');
}

// #R5-25: one shared loudness trim keeps authored level differences between variants.
const varied = (output: SoundRecipe['output']): SoundRecipe => {
  const base = fixture();
  const seq = base.sequences[0]!;
  const step = { ...seq.steps[0]!, vary: { ...seq.steps[0]!.vary!, gain: [0.5, 1.5] as const } };
  return { ...base, sequences: [{ ...seq, steps: [step] }], output };
};
const levelRatio = (products: ReturnType<typeof compileSoundRecipe>): number =>
  products[0]!.rms / products[1]!.rms;
const authored = levelRatio(compileSoundRecipe(varied({ gainDb: -12, peakDb: -3 })));
const targeted = levelRatio(compileSoundRecipe(varied({ gainDb: 0, peakDb: -3, targetLufs: -14 })));
assert.ok(Math.abs(authored - 1) > 0.05, `fixture must carry a vary_gain spread (${authored})`);
assert.ok(
  Math.abs(targeted / authored - 1) < 0.01,
  `target must not cancel vary_gain: ${targeted} vs ${authored}`,
);

// #R5-24: `gain` and `target` cannot be combined, and `target` hits within 1 LU.
const loudness = (products: ReturnType<typeof compileSoundRecipe>): number[] =>
  products.map((p) => {
    const { pcm } = decodeCanonicalPcm16Samples(p.wav);
    return measureLufs(pcm, p.channels, p.sample_rate);
  });
const energyMean = (values: number[]): number =>
  10 * Math.log10(values.reduce((sum, v) => sum + 10 ** (v / 10), 0) / values.length);
const targetMean = energyMean(
  loudness(compileSoundRecipe(varied({ gainDb: 0, peakDb: -1, targetLufs: -14, limit: true }))),
);
assert.ok(Math.abs(targetMean + 14) <= 1, `target -14 must land within 1 LU (${targetMean})`);

// The alternate seed selects a gain low enough to survive PCM16 but fall below the LUFS gate.
const mixedBase = fixture();
const mixedSequence = mixedBase.sequences[0]!;
const mixedProducts = compileSoundRecipe({
  ...mixedBase,
  sequences: [
    { ...mixedSequence, steps: [{ ...mixedSequence.steps[0]!, vary: { gain: [0, 1] } }] },
  ],
  variants: [mixedBase.variants[0]!, { id: 'alternate', seed: 14814 }],
  output: { gainDb: 0, peakDb: -1, targetLufs: -18 },
});
const mixedLevels = loudness(mixedProducts);
assert.ok(mixedProducts.every((product) => product.rms > 0));
assert.equal(mixedLevels.filter((value) => value === -Infinity).length, 1);
const mixedMean = energyMean(mixedLevels);
assert.ok(Math.abs(mixedMean + 18) <= 1, `decoded mixed variant set measured ${mixedMean} LUFS`);

assert.throws(
  () => compileSoundRecipe(varied({ gainDb: -3, peakDb: -1, targetLufs: -14, limit: true })),
  /gain cannot be combined with target/,
);

// #R5-25: a trim outside -12..+18 dB fails instead of silently missing `target`.
assert.throws(
  () => compileSoundRecipe(varied({ gainDb: 0, peakDb: -3, targetLufs: -30 })),
  /loudness trim .* is outside -12\.\.\+18 dB/,
);

// #615: most energy in this 50 ms sound arrives inside the 20 ms release.
const lateBase = varied({ gainDb: 0, peakDb: -1, targetLufs: -18 });
const lateSequence = lateBase.sequences[0]!;
const latePeak: SoundRecipe = {
  ...lateBase,
  channels: 2,
  duration: 0.05,
  voices: [
    {
      ...lateBase.voices[0]!,
      gain: {
        domain: 'linear',
        interpolation: 'linear',
        points: [
          { at: 0, value: 0 },
          { at: 0.72, value: 0 },
          { at: 0.96, value: 1 },
          { at: 1, value: 0 },
        ],
      },
    },
  ],
  sequences: [
    { ...lateSequence, steps: [{ ...lateSequence.steps[0]!, duration: 0.05, gain: 0.5 }] },
  ],
};
const lateSolo = compileSoundRecipe({ ...latePeak, variants: [latePeak.variants[0]!] });
const [lateSoloLufs] = loudness(lateSolo);
assert.ok(
  Math.abs(lateSoloLufs! + 18) <= 1,
  `decoded 50 ms one-shot measured ${lateSoloLufs} LUFS`,
);

const lateVariants = compileSoundRecipe(latePeak);
const lateMean = energyMean(loudness(lateVariants));
assert.ok(Math.abs(lateMean + 18) <= 1, `decoded variant set measured ${lateMean} LUFS`);
const lateFixedGain = compileSoundRecipe({ ...latePeak, output: { gainDb: 0, peakDb: -1 } });
const lateRatio = levelRatio(lateFixedGain);
assert.ok(Math.abs(lateRatio - 1) > 0.05, 'late-peak fixture must have distinct variant levels');
assert.ok(Math.abs(levelRatio(lateVariants) / lateRatio - 1) < 0.01);
for (const { wav } of [...lateSolo, ...lateVariants]) {
  const { pcm, channels } = decodeCanonicalPcm16Samples(wav);
  assert.deepEqual([...pcm.subarray(-channels)], [0, 0]);
}

assert.throws(
  () =>
    compileSoundRecipe({ ...latePeak, output: { ...latePeak.output, peakDb: -12, limit: true } }),
  (error) =>
    error instanceof SoundError &&
    error.path === 'recipe.output.targetLufs' &&
    /delivered loudness .* misses target -18 LUFS/.test(error.detail),
);

assert.throws(
  () => compileSoundRecipe({ ...latePeak, output: { ...latePeak.output, peakDb: -12 } }),
  (error) =>
    error instanceof SoundError &&
    error.path === 'recipe.output.targetLufs' &&
    /target -18 LUFS exceeds the peak ceiling/.test(error.detail),
);

const loopBase = fixture();
const loopSequence = loopBase.sequences[0]!;
const loopTarget = compileSoundRecipe({
  ...loopBase,
  sequences: [{ ...loopSequence, steps: [{ ...loopSequence.steps[0]!, gain: 0.5 }] }],
  variants: [loopBase.variants[0]!],
  playback: { kind: 'loop', start: 0.2, end: 0.8, crossfade: 0.04 },
  output: { gainDb: 0, peakDb: -1, targetLufs: -18, limit: true },
});
const [loopLufs] = loudness(loopTarget);
assert.ok(Math.abs(loopLufs! + 18) <= 1, `decoded loop cycle measured ${loopLufs} LUFS`);
const loopPcm = decodeCanonicalPcm16Samples(loopTarget[0]!.wav).pcm;
assert.notEqual(loopPcm.at(-1), 0, 'the baked loop retains its seam sample');

// #R5-26: drift seeds are distinct per voice and variant; an explicit seed wins.
const drifting: SoundRecipe = {
  ...fixture(),
  voices: [
    { ...fixture().voices[0]!, id: 'a', drift: { target: 'gain', depth: 0.5, rate: 2 } },
    { ...fixture().voices[0]!, id: 'b', drift: { target: 'gain', depth: 0.5, rate: 2 } },
    { ...fixture().voices[0]!, id: 'c', drift: { target: 'gain', depth: 0.5, rate: 2, seed: 9 } },
  ],
};
const [v0, v1] = drifting.variants;
const [a, b, c] = drifting.voices;
const seeds = [
  resolveDriftSeed(drifting, v0!, a!),
  resolveDriftSeed(drifting, v0!, b!),
  resolveDriftSeed(drifting, v1!, a!),
];
assert.equal(new Set(seeds).size, 3, 'drift seeds must differ per voice and variant');
assert.equal(resolveDriftSeed(drifting, v0!, a!), seeds[0], 'drift seed is deterministic');
assert.equal(resolveDriftSeed(drifting, v1!, c!), 9, 'explicit drift.seed overrides');
const curve = (seed: number) =>
  [0.1, 0.3, 0.5, 0.7].map((p) => sampleCircularDrift(48000, p, 48000, a!.drift!, seed));
assert.notDeepEqual(curve(seeds[0]!), curve(seeds[1]!), 'distinct seeds give distinct curves');

// #R5-27: pitch drift adds no latency; at zero depth it is sample-identical to no drift.
const plain = fixture();
const pitched: SoundRecipe = {
  ...plain,
  voices: [{ ...plain.voices[0]!, drift: { target: 'pitch', depth: 0, rate: 1 } }],
};
const dry = renderValidatedRecipe(plain);
const wet = renderValidatedRecipe(pitched);
let maxDiff = 0;
for (let i = 0; i < dry.length; i++) maxDiff = Math.max(maxDiff, Math.abs(dry[i]! - wet[i]!));
assert.ok(maxDiff < 1e-12, `pitch drift must not delay the voice (max diff ${maxDiff})`);
console.log(
  'release: one-shot fade tail, target-owned loudness, shared variant loudness trim, per-voice drift seeds, zero-latency pitch drift passed',
);

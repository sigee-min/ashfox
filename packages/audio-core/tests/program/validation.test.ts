import assert from 'node:assert/strict';
import type { SoundRecipe, SoundSource } from '../../src/contract';
import { renderValidatedRecipe } from '../../src/render';
import { readRecipe } from '../../src/read';
import { SoundError } from '../../src/validate';
import { fixture } from './fixture';

const assertSoundError = (fn: () => unknown, pattern: RegExp, label: string): void => {
  assert.throws(
    fn,
    (err: unknown) => err instanceof SoundError && pattern.test(err.message),
    `expected SoundError matching ${pattern} for ${label}`,
  );
};

const base = fixture();

// 1. Legacy output.softClip rejected.
assertSoundError(
  () => readRecipe({ ...base, output: { gainDb: 0, peakDb: -1, softClip: true } }),
  /softClip.*unknown field/,
  'output.softClip',
);

// 2. Legacy noise.color = 'crackle' and noise.density rejected.
assertSoundError(
  () =>
    readRecipe({
      ...base,
      voices: [{ ...base.voices[0], source: { kind: 'noise', color: 'crackle' } }],
    }),
  /expected white \| pink \| brown/,
  'noise.color crackle',
);

assertSoundError(
  () =>
    readRecipe({
      ...base,
      voices: [{ ...base.voices[0], source: { kind: 'noise', color: 'white', density: 50 } }],
    }),
  /density.*unknown field/,
  'noise.density',
);

// 3. Empty space: {} rejected.
assertSoundError(
  () => readRecipe({ ...base, space: {} }),
  /space requires preset or at least one parameter/,
  'empty space',
);

// 4. Material bounces with strike != 'bounce' rejected.
assertSoundError(
  () =>
    readRecipe({
      ...base,
      voices: [
        {
          ...base.voices[0],
          source: { kind: 'material', material: 'steel', pitch: 440, strike: 'mallet', bounces: 3 },
        },
      ],
    }),
  /bounces requires strike = bounce/,
  'bounces with mallet',
);

assertSoundError(
  () =>
    readRecipe({
      ...base,
      voices: [
        {
          ...base.voices[0],
          source: { kind: 'material', material: 'steel', pitch: 440, bounces: 3 },
        },
      ],
    }),
  /bounces requires strike = bounce/,
  'bounces without strike',
);

// 5. Mono output.width !== 1 rejected (both explicit channels: 1 and width != 1).
assertSoundError(
  () => readRecipe({ ...base, channels: 1, output: { gainDb: 0, peakDb: -1, width: 1.2 } }),
  /width requires channels = 2/,
  'mono output.width > 1',
);

assertSoundError(
  () => readRecipe({ ...base, channels: 1, output: { gainDb: 0, peakDb: -1, width: 0 } }),
  /width requires channels = 2/,
  'mono output.width = 0',
);

// 6. Mismatched vocal formants / bandwidths lengths rejected, and vocal missing both vowels and formants rejected.
assertSoundError(
  () =>
    readRecipe({
      ...base,
      voices: [
        {
          ...base.voices[0],
          source: {
            kind: 'vocal',
            pitch: 220,
            formants: [500, 1500, 2500],
            bandwidths: [100, 200, 300, 400],
          },
        },
      ],
    }),
  /expected 3 bandwidths to match formants/,
  'vocal 3 formants vs 4 bandwidths',
);

assertSoundError(
  () =>
    readRecipe({
      ...base,
      voices: [{ ...base.voices[0], source: { kind: 'vocal', pitch: 220 } }],
    }),
  /vocal requires vowels or formants/,
  'vocal without vowels or formants',
);

// 7. Boundary & duck/drift/resonator checks.
assertSoundError(
  () => readRecipe({ ...base, space: { mix: 0.9 } }),
  /recipe\.space\.mix/,
  'space.mix > 0.7',
);

assertSoundError(
  () => readRecipe({ ...base, output: { gainDb: 0, peakDb: -1, targetLufs: -3 } }),
  /recipe\.output\.targetLufs/,
  'targetLufs > -6',
);

assertSoundError(
  () =>
    readRecipe({
      ...base,
      voices: [{ ...base.voices[0], duck: { by: 'tone', amount: 0.5, releaseMs: 80 } }],
    }),
  /cannot duck itself/,
  'self duck',
);

assertSoundError(
  () =>
    readRecipe({
      ...base,
      channels: 1,
      voices: [{ ...base.voices[0], drift: { target: 'pan', depth: 0.3 } }],
    }),
  /pan drift requires channels = 2/,
  'mono pan drift',
);

assertSoundError(
  () =>
    readRecipe({
      ...base,
      voices: [{ ...base.voices[0], source: { kind: 'resonator' } }],
    }),
  /unsupported source resonator/,
  'legacy resonator rejected',
);

// Validate the same authored values that enter the actual stereo DSP.
const withSource = (source: SoundSource): SoundRecipe => ({
  ...base,
  channels: 2,
  voices: [{ ...base.voices[0]!, source }],
});

const comparePcm = (a: Float64Array, b: Float64Array): number =>
  Buffer.compare(
    Buffer.from(a.buffer, a.byteOffset, a.byteLength),
    Buffer.from(b.buffer, b.byteOffset, b.byteLength),
  );

const assertEffectiveRange = (
  makeRecipe: (value: number) => SoundRecipe,
  path: RegExp,
  [outsideMin, min, nearMin, nearMax, max, outsideMax]: readonly [
    number,
    number,
    number,
    number,
    number,
    number,
  ],
): void => {
  assertSoundError(() => readRecipe(makeRecipe(outsideMin)), path, 'below minimum');
  assertSoundError(() => readRecipe(makeRecipe(outsideMax)), path, 'above maximum');
  const recipes = [min, nearMin, nearMax, max].map((value) => readRecipe(makeRecipe(value)));
  for (const variant of base.variants) {
    const [low, lowNeighbor, highNeighbor, high] = recipes.map((recipe) =>
      renderValidatedRecipe(recipe, variant.id),
    );
    assert.ok(
      low!.some((sample) => sample !== 0),
      `silent minimum: ${path}`,
    );
    assert.ok(
      high!.some((sample) => sample !== 0),
      `silent maximum: ${path}`,
    );
    assert.notEqual(comparePcm(low!, lowNeighbor!), 0, `collapsed minimum: ${path}`);
    assert.notEqual(comparePcm(high!, highNeighbor!), 0, `collapsed maximum: ${path}`);
    assert.equal(
      comparePcm(high!, renderValidatedRecipe(recipes[3]!, variant.id)),
      0,
      `unstable maximum: ${path}`,
    );
  }
};

assertEffectiveRange(
  (thickness) => withSource({ kind: 'whoosh', velocity: 0.6, thickness }),
  /source\.thickness/,
  [0.004, 0.005, 0.05, 1.9, 2, 2.001],
);
assertEffectiveRange(
  (itdMs) =>
    withSource({
      kind: 'granular',
      texture: 'spark',
      density: 90,
      stereoWidth: 1,
      itdMs,
    }),
  /source\.itdMs/,
  [-0.001, 0, 0.1, 0.4, 0.6, 0.601],
);
assertEffectiveRange(
  (bandwidth) =>
    withSource({
      kind: 'vocal',
      pitch: 180,
      formants: [450, 1300, 2500, 3400],
      bandwidths: [bandwidth, bandwidth, bandwidth, bandwidth],
    }),
  /source\.bandwidths\[0\]/,
  [39, 40, 41, 800, 1500, 1501],
);
assertEffectiveRange(
  (size) => ({ ...base, channels: 2, space: { mix: 0.5, preDelayMs: 0, size } }),
  /recipe\.space\.size/,
  [0.199, 0.2, 0.25, 2.5, 3, 3.001],
);

process.stdout.write('validation: fail-closed SoundError guards passed\n');

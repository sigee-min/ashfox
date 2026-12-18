import assert from 'node:assert/strict';
import { compileSoundSource, SoundSyntaxError } from '../../src';
import type { SoundRecipe, SoundSource } from '../../src/contract';
import { readRecipe } from '../../src/read';
import { renderValidatedRecipe } from '../../src/render';
import { SoundError } from '../../src/validate';
import { fixture, native } from './fixture';

const assertSoundError = (fn: () => unknown, pattern: RegExp, label: string): void => {
  assert.throws(
    fn,
    (err: unknown) => err instanceof SoundError && pattern.test(err.message),
    `expected SoundError matching ${pattern} for ${label}`,
  );
};

const base = fixture();
const v0 = base.voices[0]!;
const invalidRecipes: readonly [unknown, RegExp, string][] = [
  [
    { ...base, output: { gainDb: 0, peakDb: -1, softClip: true } },
    /softClip.*unknown field/,
    'softClip',
  ],
  [{ ...base, output: { rmsDb: -18, peakDb: -3 } }, /rmsDb/, 'rmsDb'],
  [{ ...base, format: 1 }, /unknown field/, 'unknown root'],
  [
    { ...base, voices: [{ ...v0, source: { kind: 'noise', color: 'crackle' } }] },
    /expected white \| pink \| brown/,
    'crackle',
  ],
  [
    { ...base, voices: [{ ...v0, source: { kind: 'noise', color: 'white', density: 50 } }] },
    /density.*unknown field/,
    'noise.density',
  ],
  [{ ...base, space: {} }, /space requires preset or at least one parameter/, 'empty space'],
  [{ ...base, space: { mix: 0.9 } }, /recipe\.space\.mix/, 'space.mix > 0.7'],
  [
    { ...base, output: { gainDb: 0, peakDb: -1, targetLufs: -3 } },
    /recipe\.output\.targetLufs/,
    'targetLufs > -6',
  ],
  [
    { ...base, channels: 1, output: { gainDb: 0, peakDb: -1, width: 1.2 } },
    /width requires channels = 2/,
    'mono width',
  ],
  [
    {
      ...base,
      voices: [
        {
          ...v0,
          source: { kind: 'material', material: 'steel', pitch: 440, strike: 'mallet', bounces: 3 },
        },
      ],
    },
    /bounces requires strike = bounce/,
    'bounces',
  ],
  [
    {
      ...base,
      voices: [
        {
          ...v0,
          source: {
            kind: 'vocal',
            pitch: 220,
            formants: [500, 1500, 2500],
            bandwidths: [100, 200, 300, 400],
          },
        },
      ],
    },
    /expected 3 bandwidths to match formants/,
    'vocal bw',
  ],
  [
    { ...base, voices: [{ ...v0, source: { kind: 'vocal', pitch: 220 } }] },
    /vocal requires vowels or formants/,
    'vocal empty',
  ],
  [
    { ...base, voices: [{ ...v0, duck: { by: 'tone', amount: 0.5, releaseMs: 80 } }] },
    /cannot duck itself/,
    'self duck',
  ],
  [
    { ...base, channels: 1, voices: [{ ...v0, drift: { target: 'pan', depth: 0.3 } }] },
    /pan drift requires channels = 2/,
    'mono pan drift',
  ],
  [
    { ...base, voices: [{ ...v0, source: { kind: 'resonator' } }] },
    /unsupported source resonator/,
    'resonator',
  ],
];
for (const [recipe, pattern, label] of invalidRecipes) {
  assertSoundError(() => readRecipe(recipe), pattern, label);
}

const withSource = (source: SoundSource): SoundRecipe => ({
  ...base,
  channels: 2,
  voices: [{ ...v0, source }],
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
  assertSoundError(() => readRecipe(makeRecipe(outsideMin)), path, 'below min');
  assertSoundError(() => readRecipe(makeRecipe(outsideMax)), path, 'above max');
  const [low, lowN, highN, high] = [min, nearMin, nearMax, max].map((v) =>
    renderValidatedRecipe(readRecipe(makeRecipe(v)), base.variants[0]!.id),
  );
  assert.ok(low!.some((s) => s !== 0) && high!.some((s) => s !== 0), `silent: ${path}`);
  assert.notEqual(comparePcm(low!, lowN!), 0, `collapsed min: ${path}`);
  assert.notEqual(comparePcm(high!, highN!), 0, `collapsed max: ${path}`);
};

assertEffectiveRange(
  (thickness) => withSource({ kind: 'whoosh', velocity: 0.6, thickness }),
  /source\.thickness/,
  [0.004, 0.005, 0.05, 1.9, 2, 2.001],
);
assertEffectiveRange(
  (itdMs) => withSource({ kind: 'granular', texture: 'spark', density: 90, stereoWidth: 1, itdMs }),
  /source\.itdMs/,
  [-0.001, 0, 0.1, 0.4, 0.6, 0.601],
);
assertEffectiveRange(
  (bw) =>
    withSource({
      kind: 'vocal',
      pitch: 180,
      formants: [450, 1300, 2500, 3400],
      bandwidths: [bw, bw, bw, bw],
    }),
  /source\.bandwidths\[0\]/,
  [39, 40, 41, 800, 1500, 1501],
);
assertEffectiveRange(
  (size) => ({ ...base, channels: 2, space: { mix: 0.5, preDelayMs: 0, size } }),
  /recipe\.space\.size/,
  [0.199, 0.2, 0.25, 2.5, 3, 3.001],
);

// FX bounds: exact edge compiles deterministically, out-of-range throws SoundSyntaxError.
const fxBase = native(base);
for (const [kind, field, edge, outside, unit, range] of [
  ['chorus', 'rate', 8, 10, 'hz', '0.05..8'],
  ['phaser', 'stages', 8, 12, '', 'integer 2..8'],
  ['delay', 'feedback', 0.92, 0.95, '', '0..0.92'],
  ['delay', 'damping', 300, 200, 'hz', '300..18000'],
  ['shimmer', 'feedback', 0.85, 0.95, '', '0..0.85'],
] as const) {
  const time = kind === 'delay' ? ' time_ms = 40ms;' : '';
  const withFx = (v: number) =>
    fxBase.replace(
      'voice tone : fm {',
      `voice tone : fm {\n    fx : ${kind} { mix = 0.5;${time} ${field} = ${v}${unit}; }`,
    );
  assert.equal(compileSoundSource(withFx(edge), 'fx.ashfox').length, 2);
  assert.throws(
    () => compileSoundSource(withFx(outside), 'fx.ashfox'),
    (error) =>
      error instanceof SoundSyntaxError &&
      error.detail.includes(`.fx[0].${field}: expected ${range}`),
  );
}

process.stdout.write('validation: fail-closed SoundError and FX boundary guards passed\n');

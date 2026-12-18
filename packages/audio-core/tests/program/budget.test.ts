import assert from 'node:assert/strict';
import {
  compareText,
  exceedsUtf8ByteLimit,
  utf8ContractByteLength,
} from '@ashfox/internal-contracts';
import { parseSoundSource, soundRecipeBudget } from '../../src';
import type { SoundRecipe, SoundVoice } from '../../src/contract';
import { readRecipe } from '../../src/read';
import { envelope, fixture, native } from './fixture';
const base = fixture();
assert.deepEqual(soundRecipeBudget(base), {
  eventFrames: 96000,
  weightedFrames: 96000 * 129,
  variantWork: [...base.variants]
    .sort((a, b) => compareText(a.id, b.id))
    .map(({ id }) => ({ id, weightedFrames: 48000 * 129 })),
  outputFrames: 96000,
});
for (const [key, value] of [
  ['duration', 31],
  ['sample_rate', 44100],
  ['seed', 0],
  ['seed', 1.5],
  ['seed', NaN],
] as const)
  assert.throws(() => readRecipe({ ...base, [key]: value }));
assert.throws(() => parseSoundSource(native(base) + ' '.repeat(262144)), /256 KiB/);

const MAX_SOUND_SOURCE_BYTES = 262144;
const referenceEncoder = new TextEncoder();
for (const sample of [
  '',
  'ascii-only',
  'caf\u00e9',
  '\u3042',
  '\u{1f3b5}',
  '\ud800',
  'a\u00e9\u3042\u{1f3b5}\ud800\udfff',
]) {
  const expected = referenceEncoder.encode(sample).length;
  assert.equal(utf8ContractByteLength(sample), expected);
  assert.equal(exceedsUtf8ByteLimit(sample, expected), false);
  if (expected > 0) assert.equal(exceedsUtf8ByteLimit(sample, expected - 1), true);
}

const baseSource = native(base);
const buildCommentedSource = (unit: string, unitBytes: number, targetBytes: number): string => {
  const prefix = `${baseSource}\n// `;
  const remaining = targetBytes - referenceEncoder.encode(prefix).length;
  const count = Math.floor(remaining / unitBytes);
  return prefix + unit.repeat(count) + ' '.repeat(remaining - count * unitBytes);
};
const boundaryFixtures = (
  [
    ['ascii', ' ', 1],
    ['3-byte', '\u3042', 3],
    ['4-byte-surrogate-pair', '\u{1f3b5}', 4],
    ['lone-high-surrogate', '\ud800', 3],
  ] as const
).map(([label, unit, unitBytes]) => ({
  label,
  exact: buildCommentedSource(unit, unitBytes, MAX_SOUND_SOURCE_BYTES),
  overByOne: buildCommentedSource(unit, unitBytes, MAX_SOUND_SOURCE_BYTES + 1),
}));
const fastPathOversized = `${baseSource}${' '.repeat(MAX_SOUND_SOURCE_BYTES + 1)}`;
assert.ok(fastPathOversized.length > MAX_SOUND_SOURCE_BYTES);

const originalEncode = TextEncoder.prototype.encode;
TextEncoder.prototype.encode = function encodeGuard(): never {
  throw new Error('unexpected TextEncoder.prototype.encode call');
};
try {
  assert.throws(
    () => parseSoundSource(fastPathOversized, 'huge.ashfox'),
    /^Error: huge\.ashfox:1:1: sound source exceeds 256 KiB$/,
  );
  for (const entry of boundaryFixtures) {
    if (entry.label !== 'ascii') assert.ok(entry.overByOne.length <= MAX_SOUND_SOURCE_BYTES);
    assert.equal(parseSoundSource(entry.exact, `${entry.label}.ashfox`).id, base.id);
    assert.throws(
      () => parseSoundSource(entry.overByOne, `${entry.label}.ashfox`),
      new RegExp(`^Error: ${entry.label}\\.ashfox:1:1: sound source exceeds 256 KiB$`),
    );
  }
} finally {
  TextEncoder.prototype.encode = originalEncode;
}
assert.throws(() => parseSoundSource('ashfox 1sound x {}'), /whitespace/);
assert.throws(
  () => readRecipe({ ...base, variants: [base.variants[0], base.variants[0]] }),
  /duplicate/,
);
assert.throws(
  () =>
    readRecipe({
      ...base,
      sequences: [
        { ...base.sequences[0], steps: [{ ...base.sequences[0].steps[0], voice: 'missing' }] },
      ],
    }),
  /unknown voice/,
);
const long: SoundRecipe = {
  ...base,
  duration: 30,
  variants: Array.from({ length: 8 }, (_, i) => ({ id: `v${i}`, seed: i + 1 })),
  sequences: [
    {
      ...base.sequences[0],
      steps: Array.from({ length: 3 }, (_, i) => ({
        ...base.sequences[0].steps[0],
        id: `s${i}`,
        duration: 30,
      })),
    },
  ],
};
assert.throws(() => readRecipe(long), /event frame budget/);
const expensive = {
  ...long,
  sequences: [{ ...long.sequences[0], steps: [long.sequences[0].steps[0]] }],
  voices: [
    {
      ...base.voices[0],
      source: {
        kind: 'material',
        material: 'steel',
        pitch: 440,
        modes: 24,
      },
    },
  ],
};
assert.throws(() => readRecipe(expensive), /weighted DSP frame budget/);
const maximumCurve = {
  domain: 'linear',
  interpolation: 'linear',
  points: Array.from({ length: 16 }, (_, i) => ({
    at: i / 15,
    value: i === 0 || i === 15 ? 0 : 0.5,
  })),
};
const voices = Array.from({ length: 16 }, (_, i) => ({
  ...base.voices[0],
  id: `v${i}`,
  gain: maximumCurve,
  highpass: { ...maximumCurve, points: maximumCurve.points.map((p) => ({ ...p, value: 20 })) },
  lowpass: { ...maximumCurve, points: maximumCurve.points.map((p) => ({ ...p, value: 8000 })) },
  source: {
    kind: 'fm',
    ratio: 1,
    vibratoHz: 0,
    vibratoCents: 0,
    index: maximumCurve,
    pitch: { ...maximumCurve, points: maximumCurve.points.map((p) => ({ ...p, value: 440 })) },
  },
}));
assert.throws(
  () =>
    readRecipe({
      ...base,
      voices,
      sequences: [
        {
          ...base.sequences[0],
          steps: voices.map((v) => ({ ...base.sequences[0].steps[0], id: v.id, voice: v.id })),
        },
      ],
    }),
  /curve knot limit 1024/,
);
// Exactly 192M weighted units (including a 13-frame phase pre-roll), then one more frame.
const RATE = 48000;
const modulatedVoice: SoundVoice = {
  id: 'tone',
  source: { kind: 'noise', color: 'white' },
  gain: envelope(),
  fx: [{ kind: 'phaser', mix: 0.5, stages: 8 }],
};
const atBudget: SoundRecipe = {
  ...base,
  duration: 1411664 / RATE,
  voices: [modulatedVoice],
  sequences: [
    {
      id: 'sparse',
      start: 0,
      steps: [{ id: 'note', voice: 'tone', at: 13 / RATE, duration: 0.02 }],
    },
  ],
  variants: Array.from({ length: 8 }, (_, i) => ({ id: `v${i}`, seed: i + 1 })),
};
assert.equal(soundRecipeBudget(atBudget).weightedFrames, 192000000);
assert.throws(
  () => soundRecipeBudget({ ...atBudget, duration: 1411665 / RATE }),
  /weighted DSP frame budget 192000000; received 192000136/,
);

// Rerendered duck chain exceeding the weighted DSP budget.
const chainVoices: SoundVoice[] = Array.from({ length: 7 }, (_, i) => ({
  ...modulatedVoice,
  id: `v${i}`,
  fx: [{ kind: 'delay', mix: 0.5, timeMs: 17, feedback: 0.7 }],
  ...(i > 0 ? { duck: { by: `v${i - 1}`, amount: 0.8, releaseMs: 130 } } : {}),
}));
assert.throws(
  () =>
    soundRecipeBudget({
      ...base,
      channels: 2,
      duration: 10,
      variants: atBudget.variants,
      voices: chainVoices,
      sequences: [
        {
          id: 'chain',
          start: 0,
          steps: [...chainVoices]
            .reverse()
            .map((v, i) => ({ id: `s_${i}`, voice: v.id, at: 0, duration: 0.02 })),
        },
      ],
    }),
  /weighted DSP frame budget/,
);

process.stdout.write(
  'budget: closed bounds, identities, parser bytes, expanded work/event/curve budgets passed\n',
);

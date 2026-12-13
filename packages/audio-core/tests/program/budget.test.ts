import assert from 'node:assert/strict';
import {
  compareText,
  exceedsUtf8ByteLimit,
  utf8ContractByteLength,
} from '@ashfox/internal-contracts';
import { parseSoundSource, soundRecipeBudget } from '../../src';
import type { SoundRecipe, SoundVoice } from '../../src/contract';
import { readRecipe } from '../../src/read';
import { schedule } from '../../src/schedule';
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
const exactUtf8Samples = [
  '',
  'ascii-only',
  'caf\u00e9',
  '\u0080\u07ff',
  '\u0800\u3042\uffff',
  '\u{1f3b5}\u{1d11e}',
  '\ud800',
  '\udfff',
  '\ud800a',
  '\ud800\u{1f3b5}',
  'a\u00e9\u3042\u{1f3b5}\ud800\udfff',
];
for (const sample of exactUtf8Samples) {
  const expected = referenceEncoder.encode(sample).length;
  assert.equal(utf8ContractByteLength(sample), expected);
  assert.equal(exceedsUtf8ByteLimit(sample, expected), false);
  if (expected > 0) assert.equal(exceedsUtf8ByteLimit(sample, expected - 1), true);
}

const baseSource = native(base);
const buildCommentedSource = (unit: string, unitBytes: number, targetBytes: number): string => {
  const prefix = `${baseSource}\n// `;
  const prefixBytes = referenceEncoder.encode(prefix).length;
  const remaining = targetBytes - prefixBytes;
  assert.ok(remaining >= unitBytes, 'fixture prefix must leave room for payload');
  const count = Math.floor(remaining / unitBytes);
  const pad = remaining - count * unitBytes;
  const source = prefix + unit.repeat(count) + ' '.repeat(pad);
  assert.equal(referenceEncoder.encode(source).length, targetBytes);
  return source;
};

const boundaryCases: ReadonlyArray<readonly [string, string, number]> = [
  ['ascii', ' ', 1],
  ['2-byte', '\u00e9', 2],
  ['3-byte', '\u3042', 3],
  ['4-byte-surrogate-pair', '\u{1f3b5}', 4],
  ['lone-high-surrogate', '\ud800', 3],
  ['lone-low-surrogate', '\udfff', 3],
];

const boundaryFixtures = boundaryCases.map(([label, unit, unitBytes]) => ({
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
// Work units count the same voice spans and FX stages as the renderer, in
// addition to the original weighted dry event support (noise + one gain curve).
const RATE = 48000;
const EVENT_FRAMES = 960;
const dryWork = EVENT_FRAMES * 3;
const modulatedVoice: SoundVoice = {
  id: 'tone',
  source: { kind: 'noise', color: 'white' },
  gain: envelope(),
  fx: [{ kind: 'phaser', mix: 0.5, stages: 4 }],
};
const sparse: SoundRecipe = {
  ...base,
  duration: 2,
  voices: [modulatedVoice],
  sequences: [
    {
      id: 'sparse',
      start: 0,
      steps: [{ id: 'note', voice: 'tone', at: 1.5, duration: 0.02 }],
    },
  ],
};
const sparseWork = dryWork + (24000 - EVENT_FRAMES) + 8 * 24000 + 72000;
for (const channels of [1, 2] as const) {
  assert.equal(soundRecipeBudget({ ...sparse, channels }).weightedFrames, 2 * sparseWork);
}

// Feed-forward tails compose and clip at the output boundary; bypassed FX
// contribute neither a tail nor a phase pre-roll.
const finiteFx: SoundVoice = {
  ...modulatedVoice,
  fx: [
    { kind: 'chorus', mix: 0.5, depth: 0 },
    { kind: 'delay', mix: 0.5, timeMs: 20, feedback: 0 },
    { kind: 'phaser', mix: 0, stages: 8 },
  ],
};
for (const [at, span] of [
  [1.5, EVENT_FRAMES + 912 + 960],
  [1.96, 1920],
] as const) {
  const recipe: SoundRecipe = {
    ...sparse,
    voices: [finiteFx],
    sequences: [
      { id: 'sparse', start: 0, steps: [{ id: 'note', voice: 'tone', at, duration: 0.02 }] },
    ],
  };
  const expected = dryWork + span - EVENT_FRAMES + (6 + 2) * span + Math.round(at * RATE);
  assert.equal(soundRecipeBudget(recipe).weightedFrames, 2 * expected);
}

const shimmerSpan = EVENT_FRAMES + 6002;
const shimmerWork = dryWork + shimmerSpan - EVENT_FRAMES + 4 * shimmerSpan + 72000;
assert.equal(
  soundRecipeBudget({
    ...sparse,
    voices: [
      { ...modulatedVoice, fx: [{ kind: 'shimmer', mix: 0.5, feedback: 0, shiftSemitones: 7 }] },
    ],
  }).weightedFrames,
  2 * shimmerWork,
);

// Seeded timing variation changes both phase pre-roll and the clipped span;
// expose the individual estimate used to weight each split worker job.
const varied: SoundRecipe = {
  ...sparse,
  sequences: [
    {
      id: 'sparse',
      start: 0,
      steps: [
        {
          id: 'note',
          voice: 'tone',
          at: 1,
          duration: 0.02,
          vary: { timing: [0, 0.4], duration: [1, 1.5] },
        },
      ],
    },
  ],
};
const variedBudget = soundRecipeBudget(varied);
const expectedVariantWork = [...varied.variants]
  .sort((a, b) => compareText(a.id, b.id))
  .map((variant) => {
    const [event] = [...schedule(varied, variant)];
    const span = 2 * RATE - event!.start;
    return {
      id: variant.id,
      weightedFrames: dryWork * 1.5 + span - event!.frames + 8 * span + event!.start,
    };
  });
assert.equal(variedBudget.eventFrames, EVENT_FRAMES * 1.5 * 2);
assert.notEqual(expectedVariantWork[0]!.weightedFrames, expectedVariantWork[1]!.weightedFrames);
assert.deepEqual(variedBudget.variantWork, expectedVariantWork);
assert.equal(
  variedBudget.weightedFrames,
  expectedVariantWork.reduce((sum, v) => sum + v.weightedFrames, 0),
);
assert.deepEqual(soundRecipeBudget(varied), variedBudget);

// Exactly 192M weighted units (including a 13-frame phase pre-roll), then
// one more output frame. The dry-only estimate was just 23,040 units.
const atBudget: SoundRecipe = {
  ...sparse,
  duration: 1411664 / RATE,
  voices: [{ ...modulatedVoice, fx: [{ kind: 'phaser', mix: 0.5, stages: 8 }] }],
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

// Full-length feedback tails fill each retained track. Five voices fit
// exactly; six and seven force increasingly many repeated trigger passes.
const chainRecipe = (count: number, channels: 1 | 2): SoundRecipe => {
  const voices: SoundVoice[] = Array.from({ length: count }, (_, i) => ({
    ...modulatedVoice,
    id: `v${i}`,
    fx: [{ kind: 'delay', mix: 0.5, timeMs: 17, feedback: 0.7 }],
    ...(i > 0 ? { duck: { by: `v${i - 1}`, amount: 0.8, releaseMs: 130 } } : {}),
  }));
  return {
    ...base,
    channels,
    voices,
    sequences: [
      {
        id: 'chain',
        start: 0,
        steps: [...voices].reverse().map((voice, i) => ({
          id: `step_${i}`,
          voice: voice.id,
          at: 0,
          duration: 0.02,
        })),
      },
    ],
  };
};
const passWork = dryWork + RATE - EVENT_FRAMES + 2 * RATE;
const duckPassWork = 3 * RATE;
for (const channels of [1, 2] as const) {
  for (const [count, rerenders] of [
    [5, 0],
    [6, 1],
    [7, 3],
  ] as const) {
    const budget = soundRecipeBudget(chainRecipe(count, channels));
    assert.equal(budget.eventFrames, count * EVENT_FRAMES * 2);
    assert.equal(
      budget.weightedFrames,
      2 * ((count + rerenders) * passWork + (count - 1 + rerenders) * duckPassWork),
    );
  }
}
// A chain with eight variants and long feedback spans can pass the dry-only
// budget and fit once per voice, yet exceed the cap solely from rerendering.
const expensiveChain = {
  ...chainRecipe(7, 2),
  duration: 10,
  variants: atBudget.variants,
};
assert.throws(() => soundRecipeBudget(expensiveChain), /weighted DSP frame budget/);

process.stdout.write(
  'budget: closed bounds, identities, parser bytes, expanded work/event/curve budgets passed\n',
);

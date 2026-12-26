import assert from 'node:assert/strict';
import { compareText } from '@ashfox/internal-contracts';
import { parseSoundUnit, soundRecipeBudget } from '../../src';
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

for (const count of [1, 2, 8]) {
  const seq = base.sequences[0]!;
  const steps = Array.from({ length: count }, (_, i) => ({ ...seq.steps[0]!, id: 'n' + i }));
  const recipe = { ...base, sequences: [{ ...seq, steps }] };
  const body = { rate: 48000, left: [1, 0.5], wet: 1 };
  const voices = [{ ...base.voices[0]!, body }];
  const budget = soundRecipeBudget({ ...recipe, voices });
  assert.equal(budget.eventFrames, count * 2 * 48001);
  assert.equal(
    budget.weightedFrames - soundRecipeBudget(recipe).weightedFrames,
    count * 2 * 48001 * 12,
  );
}

for (const [key, value] of [
  ['duration', 31],
  ['sample_rate', 44100],
  ['seed', 0],
] as const) {
  assert.throws(() => readRecipe({ ...base, [key]: value }));
}

// 256 KiB UTF-8 source limit (exact pass vs +1 byte fail, ASCII + multibyte).
const MAX_BYTES = 262144;
const enc = new TextEncoder();
const baseSource = native(base);
const padTo = (unit: string, unitBytes: number, target: number) => {
  const prefix = `${baseSource}\n// `;
  const rem = target - enc.encode(prefix).length;
  const count = Math.floor(rem / unitBytes);
  return prefix + unit.repeat(count) + ' '.repeat(rem - count * unitBytes);
};
for (const [unit, bytes] of [
  [' ', 1],
  ['\u3042', 3],
  ['\u{1f3b5}', 4],
] as const) {
  assert.equal(parseSoundUnit(padTo(unit, bytes, MAX_BYTES), 'ok.ashfox').id, base.id);
  assert.throws(() => parseSoundUnit(padTo(unit, bytes, MAX_BYTES + 1), 'over.ashfox'), /256 KiB/);
}

// Event frame, weighted DSP frame, and curve knot budgets fail closed.
const eightVariants = Array.from({ length: 8 }, (_, i) => ({ id: `v${i}`, seed: i + 1 }));
const long: SoundRecipe = {
  ...base,
  duration: 30,
  variants: eightVariants,
  sequences: [
    {
      ...base.sequences[0]!,
      steps: Array.from({ length: 3 }, (_, i) => ({
        ...base.sequences[0]!.steps[0]!,
        id: `s${i}`,
        duration: 30,
      })),
    },
  ],
};
assert.throws(() => readRecipe(long), /event frame budget/);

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
  variants: eightVariants,
};
assert.equal(soundRecipeBudget(atBudget).weightedFrames, 192000000);
assert.throws(
  () => soundRecipeBudget({ ...atBudget, duration: 1411665 / RATE }),
  /weighted DSP frame budget 192000000/,
);

const maxCurve = {
  domain: 'linear' as const,
  interpolation: 'linear' as const,
  points: Array.from({ length: 16 }, (_, i) => ({
    at: i / 15,
    value: i === 0 || i === 15 ? 0 : 0.5,
  })),
};
const knotVoices = Array.from({ length: 16 }, (_, i) => ({
  ...base.voices[0]!,
  id: `v${i}`,
  gain: maxCurve,
  highpass: { ...maxCurve, points: maxCurve.points.map((p) => ({ ...p, value: 20 })) },
  lowpass: { ...maxCurve, points: maxCurve.points.map((p) => ({ ...p, value: 8000 })) },
  source: {
    kind: 'fm' as const,
    ratio: 1,
    vibratoHz: 0,
    vibratoCents: 0,
    index: maxCurve,
    pitch: { ...maxCurve, points: maxCurve.points.map((p) => ({ ...p, value: 440 })) },
  },
}));
assert.throws(
  () =>
    readRecipe({
      ...base,
      voices: knotVoices,
      sequences: [
        {
          ...base.sequences[0]!,
          steps: knotVoices.map((v) => ({
            ...base.sequences[0]!.steps[0]!,
            id: v.id,
            voice: v.id,
          })),
        },
      ],
    }),
  /curve knot limit 1024/,
);

process.stdout.write('budget: closed bounds, UTF-8 byte limit, and DSP/knot budgets passed\n');

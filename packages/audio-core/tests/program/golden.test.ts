import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { compileSoundRecipe, compileSoundSource, parseSoundUnit } from '../../src';
import { SPACE_PRESETS, type SoundVoice } from '../../src/contract';
import { fixture, native, STD_BANKS } from './fixture';

const cases: readonly object[] = [
  { kind: 'noise', color: 'pink' },
  { kind: 'granular', texture: 'ember', density: 45, burstiness: 0.4, turbulence: 0.35 },
  { kind: 'osc', waveform: 'saw', pitch: 220, unison: 3, detuneCents: 14 },
  { kind: 'vocal', pitch: 220, vowels: 'oo -> aa -> uh', breath: 0.1, growl: 0.3, chest: 0.4 },
  { kind: 'chirp', pitch: 2000, trillHz: 20, trillCents: 100, trillDepth: 0.1, brightness: 0.5 },
  {
    kind: 'material',
    material: 'bronze',
    pitch: 320,
    hardness: 0.7,
    damping: 0.25,
    strike: 'bounce',
    bounces: 3,
  },
  {
    kind: 'whoosh',
    velocity: {
      domain: 'linear',
      interpolation: 'linear',
      points: [
        { at: 0, value: 0.3 },
        { at: 0.5, value: 2.2 },
        { at: 1, value: 0.3 },
      ],
    },
    thickness: 0.25,
    doppler: 0.7,
    noiseTone: 0.6,
  },
  {
    kind: 'waveguide',
    model: 'string',
    pitch: 240,
    damping: 0.25,
    stiffness: 0.2,
    brightness: 0.7,
  },
  { kind: 'waveguide', model: 'pipe', pitch: 330, damping: 0.2, stiffness: 0.1, brightness: 0.6 },
  {
    kind: 'shockwave',
    pitch: 55,
    riseMs: 0.3,
    durationMs: 4.5,
    punch: 0.9,
    crack: 0.85,
    tail: 0.5,
  },
  {
    kind: 'particles',
    texture: 'gravel',
    density: 320,
    impulseMs: 1.2,
    pitch: 2800,
    burstiness: 0.5,
  },
];

const base = fixture();
for (const source of cases) {
  const src = native({
    ...base,
    channels: 2,
    voices: [{ ...base.voices[0]!, source: source as SoundVoice['source'] }],
    playback: { kind: 'loop', start: 0.1, end: 0.9, crossfade: 0.02 },
    output: { ...base.output, limit: true },
  });
  const first = compileSoundSource(src, 'golden.ashfox', STD_BANKS)[0]!;
  const second = compileSoundSource(src, 'golden.ashfox', STD_BANKS)[0]!;
  assert.equal(first.channels, 2);
  assert.equal(first.frames, 37440);
  assert.equal(
    createHash('sha256').update(first.wav).digest('hex'),
    createHash('sha256').update(second.wav).digest('hex'),
  );
}

const short = {
  ...base,
  duration: 0.15,
  channels: 2 as const,
  variants: [base.variants[0]!],
  sequences: [
    { ...base.sequences[0]!, steps: [{ ...base.sequences[0]!.steps[0]!, duration: 0.12 }] },
  ],
  output: { ...base.output, limit: true },
};
for (const { kind, id, value } of parseSoundUnit(STD_BANKS[0]!.source).banks) {
  if (kind === 'scoring') continue;
  const source =
    kind === 'modal'
      ? { kind: 'material', material: value, pitch: 320 }
      : kind === 'grain'
        ? { kind: 'granular', texture: value, density: 80 }
        : { kind: 'particles', texture: value, density: 400, pitch: 2400 };
  const voices = [{ ...short.voices[0]!, source }];
  assert.ok(compileSoundRecipe({ ...short, voices })[0]!.rms > 0, `${kind} ${id}`);
}
for (const preset of SPACE_PRESETS) {
  assert.ok(compileSoundRecipe({ ...short, space: { preset, mix: 0.3 } })[0]!.rms > 0, preset);
}

process.stdout.write(
  'golden: all 10 source kinds, preset/texture catalogs, and stereo loop PCM deterministic\n',
);

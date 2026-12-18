import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { compileSoundRecipe, compileSoundSource } from '../../src';
import {
  GRANULAR_TEXTURES,
  MATERIAL_PRESETS,
  PARTICLE_TEXTURES,
  SPACE_PRESETS,
  type SoundVoice,
} from '../../src/contract';
import { readRecipe } from '../../src/read';
import { applySpace } from '../../src/space';
import { fixture, native } from './fixture';

const cases: readonly SoundVoice['source'][] = [
  { kind: 'noise', color: 'pink' },
  { kind: 'granular', texture: 'ember', density: 45, burstiness: 0.4, turbulence: 0.35 },
  { kind: 'osc', waveform: 'saw', pitch: 220, unison: 3, detuneCents: 14 },
  {
    kind: 'vocal',
    pitch: 220,
    vowels: 'oo -> aa -> uh',
    breath: 0.1,
    jitter: 0.1,
    roughness: 0.2,
    growl: 0.3,
    chest: 0.4,
    nasal: 0.2,
    rattle: 0.3,
  },
  {
    kind: 'chirp',
    pitch: 2000,
    trillHz: 20,
    trillCents: 100,
    trillDepth: 0.1,
    breath: 0.01,
    jitterCents: 20,
    brightness: 0.5,
  },
  {
    kind: 'material',
    material: 'bronze',
    pitch: 320,
    size: 1.2,
    hardness: 0.7,
    damping: 0.25,
    brightness: 0.7,
    strike: 'bounce',
    bounces: 3,
    twinBeat: 0.5,
    splash: 0.35,
    stereoSpread: 0.6,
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
  const recipe = {
    ...base,
    channels: 2 as const,
    voices: [{ ...base.voices[0]!, source }],
    playback: { kind: 'loop' as const, start: 0.1, end: 0.9, crossfade: 0.02 },
    output: { ...base.output, limit: true },
  };
  const src = native(recipe);
  const first = compileSoundSource(src, 'golden.ashfox')[0]!;
  const second = compileSoundSource(src, 'golden.ashfox')[0]!;
  assert.equal(first.channels, 2);
  assert.equal(first.frames, 37440);
  assert.equal(
    createHash('sha256').update(first.wav).digest('hex'),
    createHash('sha256').update(second.wav).digest('hex'),
  );
}

// Cover every preset/texture catalog entry through the public recipe compiler.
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
for (const material of MATERIAL_PRESETS) {
  const [p] = compileSoundRecipe({
    ...short,
    voices: [{ ...short.voices[0]!, source: { kind: 'material', material, pitch: 320 } }],
  });
  assert.ok(p!.rms > 0, `material ${material}`);
}
for (const texture of GRANULAR_TEXTURES) {
  const [p] = compileSoundRecipe({
    ...short,
    voices: [{ ...short.voices[0]!, source: { kind: 'granular', texture, density: 80 } }],
  });
  assert.ok(p!.rms > 0, `granular ${texture}`);
}
for (const texture of PARTICLE_TEXTURES) {
  const [p] = compileSoundRecipe({
    ...short,
    voices: [
      { ...short.voices[0]!, source: { kind: 'particles', texture, density: 400, pitch: 2400 } },
    ],
  });
  assert.ok(p!.rms > 0, `particles ${texture}`);
}
for (const preset of SPACE_PRESETS) {
  const [p] = compileSoundRecipe({ ...short, space: { preset, mix: 0.3 } });
  assert.ok(p!.rms > 0, `space ${preset}`);
}
// Space mix=0 bypass and mono pan rejection.
const raw = new Float64Array([0.5, -0.25, 0.1, 0.8]);
assert.equal(applySpace(raw, 2, 48000, { preset: 'cavern', mix: 0 }), raw);
assert.throws(
  () => readRecipe({ ...base, channels: 1, voices: [{ ...base.voices[0]!, pan: 0.3 }] }),
  /pan requires channels = 2/,
);

process.stdout.write(
  'golden: all 10 source kinds, preset/texture catalogs, and stereo loop PCM deterministic\n',
);

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  compileSoundRecipe,
  compileSoundSource,
  findBank,
  parseSoundUnit,
  render,
} from '../../src';
import type { SoundVoice } from '../../src/contract';
import { envelope, fixture, native, STD_BANKS } from './fixture';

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
    brightness: 0.7,
  },
  { kind: 'waveguide', model: 'blade', pitch: 320 },
  { kind: 'waveguide', model: 'creak', pitch: 220 },
  { kind: 'waveguide', model: 'pipe', pitch: 330, damping: 0.2, brightness: 0.6 },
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
  assert.ok(first.seamDelta <= first.maxAdjacentDelta);
  if ('riseMs' in source) {
    const timed = src.replace(
      'pitch =',
      'pitch_drop_ms = 4ms; punch_ms = 12ms; crack_ms = 3ms; tail_ms = 28ms; pitch =',
    );
    assert.notDeepEqual(compileSoundSource(timed, 'shock', STD_BANKS)[0]!.wav, first.wav);
    assert.throws(
      () => compileSoundSource(timed.replace('28ms', '0ms'), 'shock', STD_BANKS),
      /tailMs/,
    );
  }
  if ('vowels' in source || 'model' in source) {
    const names = 'vowels' in source ? String(source.vowels).split(' -> ') : [String(source.model)];
    const rename = (text: string) =>
      names.reduce(
        (t, n, i) => t.replace(new RegExp('\\b' + n + '\\b', 'gu'), 'custom_' + i),
        text,
      );
    const custom = STD_BANKS.map((b) => ({ ...b, source: rename(b.source) }));
    assert.deepEqual(compileSoundSource(rename(src), 'renamed', custom)[0]!.wav, first.wav);
    assert.ok(first.rms > 0 && first.peak < 1);
    if ('model' in source) {
      const override = (key: string) =>
        compileSoundSource(src.replace('pitch =', `${key} = 0.9; pitch =`), 'voice', STD_BANKS)[0]!
          .wav;
      if (source.model === 'pipe') {
        assert.throws(() => override('stiffness'), /stiffness/);
        const invalid = STD_BANKS.map((b) => ({
          ...b,
          source: b.source.replace('jet_delay =', 'stiffness = 0; jet_delay ='),
        }));
        assert.throws(() => compileSoundSource(src, 'bank', invalid), /stiffness/);
      } else assert.notDeepEqual(override('stiffness'), first.wav);
      if (source.model === 'pipe' || source.model === 'creak')
        assert.notDeepEqual(override('bow_pressure'), first.wav);
      else assert.throws(() => override('bow_pressure'), /bowPressure/);
    }
    if ('model' in source && source.model === 'blade') {
      const changed = custom.map((b) => ({
        ...b,
        source: b.source.replace('coupling = 0.18;', 'coupling = 0.6;'),
      }));
      assert.notDeepEqual(compileSoundSource(rename(src), 'changed', changed)[0]!.wav, first.wav);
    }
    if ('vowels' in source) {
      const explicit = src.replace(
        /vowels = [^;]+/u,
        'formants = [300hz,870hz,2240hz,3200hz]; bandwidths = [60hz,85hz,110hz,150hz]',
      );
      assert.deepEqual(
        compileSoundSource(explicit, 'explicit')[0]!.wav,
        compileSoundSource(src.replace(String(source.vowels), 'oo'), 'stop', STD_BANKS)[0]!.wav,
      );
    }
  }
  assert.equal(first.channels, 2);
  assert.equal(first.frames, 37440);
  assert.equal(
    createHash('sha256').update(first.wav).digest('hex'),
    createHash('sha256').update(second.wav).digest('hex'),
    JSON.stringify(source),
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
for (const excitation of [0.25, envelope(0.25)]) {
  const drift = { target: 'gain' as const, depth: 0.1 };
  const voice = { ...base.voices[0]!, excitation, drive: 6, drift };
  const driven = render({ ...short, voices: [voice] });
  const seq = short.sequences[0]!;
  const trimmed = render({
    ...short,
    voices: [voice],
    sequences: [{ ...seq, steps: [{ ...seq.steps[0]!, gain: 0.5 }] }],
  });
  assert.ok(trimmed.every((x, i) => x === driven[i]! * 0.5));
  const full = render({ ...short, voices: [{ ...voice, excitation: 1 }] });
  assert.ok(driven.some((x, i) => Math.abs(x) > Math.abs(full[i]!) * 0.3));
  assert.notDeepEqual(driven, full);
}
const banks = parseSoundUnit(STD_BANKS[0]!.source).banks;
const texture = findBank(banks, 'impulse', 'gravel')!.value;
for (const burst of [32, 128, 145]) {
  const source = { kind: 'particles' as const, texture, density: 10, burst, burstiness: 0 };
  const gain = { env: 'adsr' as const, attack: 0, decay: 0.002, sustain: 1, release: 0.01 };
  const recipe = { ...short, voices: [{ id: 'tone', source, gain }] };
  const [product] = compileSoundRecipe(recipe);
  assert.deepEqual(product!.impulses, {
    peak: Math.min(burst, 128),
    overflow: Math.max(0, burst - 128),
  });
  const pcm = render(recipe);
  assert.ok(Math.abs(pcm.slice(0, 400).reduce((a, b) => a + b, 0)) < 1e-10);
  assert.ok(pcm.slice(340, 400).every((x) => x === 0));
}
for (const { kind, id, value } of banks) {
  if (kind === 'room_ir')
    assert.ok(compileSoundRecipe({ ...short, space: { preset: value, mix: 0.3 } })[0]!.rms > 0, id);
  if (kind !== 'modal' && kind !== 'grain' && kind !== 'impulse') continue;
  const source =
    kind === 'modal'
      ? { kind: 'material', material: value, pitch: 320 }
      : kind === 'grain'
        ? { kind: 'granular', texture: value, density: 80 }
        : { kind: 'particles', texture: value, density: 400, pitch: 2400 };
  const voices = [{ ...short.voices[0]!, source }];
  assert.ok(compileSoundRecipe({ ...short, voices })[0]!.rms > 0, `${kind} ${id}`);
}

{
  const body = { rate: 24000, left: [0, 1, -1], right: [0, -1, 1], wet: 1 };
  const impulse: SoundVoice = {
    id: 'tone',
    source: { kind: 'osc', waveform: 'sine', pitch: 12000 },
    gain: 1,
    body,
    excitation: {
      domain: 'linear',
      interpolation: 'linear',
      points: [
        { at: 0, value: 0, easing: 'snap' },
        { at: 1, value: 1 },
      ],
    },
  };
  const step = { id: 'hit', voice: 'tone', at: 0, duration: 48001 / 48000 };
  const hit = (voice: SoundVoice) =>
    render({
      ...base,
      duration: 1.1,
      channels: 2,
      voices: [voice],
      sequences: [{ id: 's', start: 0, steps: [step] }],
      playback: { kind: 'loop', start: 0.1, end: 0.9, crossfade: 0.02 },
    });
  const a = Math.SQRT1_2;
  assert.deepEqual([...hit(impulse).slice(96000, 96008)], [a, -a, 0, 0, -a, a, 0, 0]);
  assert.ok(hit({ ...impulse, excitation: 0 }).every((x) => x === 0));
  const shaped = hit({
    ...impulse,
    excitation: 2,
    body: { ...body, wet: 0, attack: 1, sustain: -1 },
  });
  assert.ok(shaped[0]! > 2 && shaped.every((x) => Math.abs(x) <= 4));
  assert.ok(Math.abs(shaped[48000]!) < 0.1);
  assert.throws(() => hit({ ...impulse, body: { ...body, left: [0], right: [0] } }), /silent/);
  for (const left of [[0], Array(65).fill(1)])
    assert.throws(() => hit({ ...impulse, body: { ...body, left } }), /body/);
}

process.stdout.write(
  'golden: all 10 source kinds, preset/texture catalogs, and stereo loop PCM deterministic\n',
);

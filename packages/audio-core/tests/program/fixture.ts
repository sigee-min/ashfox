import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Control, GainControl, SoundRecipe, SoundVoice } from '../../src/contract';

const STD_BANK = resolve(__dirname, '../../../library/std/sound/bank/standard.ashfox');
export const STD_BANKS = [{ file: STD_BANK, source: readFileSync(STD_BANK, 'utf8') }];

export const envelope = (peak = 1): Control => ({
  domain: 'linear',
  interpolation: 'smooth',
  points: [
    { at: 0, value: 0 },
    { at: 0.1, value: peak },
    { at: 0.9, value: peak },
    { at: 1, value: 0 },
  ],
});

export const fixture = (): SoundRecipe => ({
  id: 'test',
  profile: 'ui',
  duration: 1,
  sample_rate: 48000,
  channels: 1,
  seed: 123,
  voices: [
    {
      id: 'tone',
      source: { kind: 'fm', pitch: 440, ratio: 1, index: 0, vibratoHz: 0, vibratoCents: 0 },
      gain: envelope(),
      highpass: 10,
      lowpass: 16000,
    },
  ],
  sequences: [
    {
      id: 'phrase',
      start: 0,
      repeat: { count: 1, period: 0 },
      steps: [
        {
          id: 'note',
          voice: 'tone',
          at: 0,
          duration: 1,
          gain: 1,
          pitchCents: 0,
          vary: { timing: [0, 0], pitchCents: [0, 0], gain: [1, 1], duration: [1, 1] },
        },
      ],
    },
  ],
  variants: [
    { id: 'base', seed: 42 },
    { id: 'alternate', seed: 43 },
  ],
  playback: { kind: 'oneshot' },
  output: { gainDb: -12, peakDb: -3 },
});

const KEY_SNAKE: Record<string, string> = {
  detuneCents: 'detune_cents',
  vibratoHz: 'vibrato_hz',
  vibratoCents: 'vibrato_cents',
  trillHz: 'trill_hz',
  trillCents: 'trill_cents',
  trillDepth: 'trill_depth',
  impulseMs: 'impulse_ms',
  riseMs: 'rise_ms',
  durationMs: 'duration_ms',
  noiseTone: 'noise_tone',
};

const FIELD_UNIT: Record<string, string> = {
  pitch: 'hz',
  vibratoHz: 'hz',
  trillHz: 'hz',
  detuneCents: 'cents',
  vibratoCents: 'cents',
  trillCents: 'cents',
  impulseMs: 'ms',
  riseMs: 'ms',
  durationMs: 'ms',
};

const fmtCtrl = (c: Control, unit = ''): string => {
  if (typeof c === 'number') return `${c}${unit}`;
  const fn = c.domain === 'log' ? 'log' : c.interpolation === 'smooth' ? 'smooth' : 'lin';
  return `${fn}(${c.points.map((p) => `${p.at}: ${p.value}${unit}`).join(' -> ')})`;
};

const fmtGain = (g: GainControl): string =>
  typeof g === 'object' && 'env' in g
    ? `gain { env = ${g.env}; attack = ${g.attack}s; }`
    : `gain = ${fmtCtrl(g)};`;

const fmtVoice = (v: SoundVoice): string => {
  const s = v.source as unknown as Record<string, unknown>;
  const lines = Object.entries(s)
    .filter(([k, val]) => k !== 'kind' && val !== undefined)
    .map(([k, val]) => {
      const unit = FIELD_UNIT[k] ?? '';
      const formatted =
        typeof val === 'number' || (val && typeof val === 'object' && 'points' in val)
          ? fmtCtrl(val as Control, unit)
          : String(val);
      return `${KEY_SNAKE[k] ?? k} = ${formatted};`;
    });
  if (v.highpass !== undefined) lines.push(`highpass = ${fmtCtrl(v.highpass, 'hz')};`);
  if (v.lowpass !== undefined) lines.push(`lowpass = ${fmtCtrl(v.lowpass, 'hz')};`);
  lines.push(fmtGain(v.gain));
  return `  voice ${v.id} : ${v.source.kind} {\n    ${lines.join('\n    ')}\n  }`;
};

export const native = (recipe: SoundRecipe): string => {
  const lines: string[] = [
    `  profile = ${recipe.profile};`,
    `  duration = ${recipe.duration}s;`,
    `  sample_rate = ${recipe.sample_rate}hz;`,
    ...(recipe.channels !== undefined ? [`  channels = ${recipe.channels};`] : []),
    `  seed = ${recipe.seed};`,
    ...recipe.voices.map(fmtVoice),
  ];
  for (const seq of recipe.sequences) {
    const inner = [
      `    start = ${seq.start}s;`,
      ...seq.steps.map(
        (st) =>
          `    step ${st.id} { voice = ${st.voice}; at = ${st.at}s; duration = ${st.duration}s; }`,
      ),
    ];
    lines.push(`  seq ${seq.id} {\n${inner.join('\n')}\n  }`);
  }
  lines.push(`  variants { ${recipe.variants.map((v) => `${v.id} = ${v.seed};`).join(' ')} }`);
  lines.push(
    recipe.playback.kind === 'oneshot'
      ? '  playback = oneshot;'
      : `  loop { at = ${recipe.playback.start}s..${recipe.playback.end}s; xfade = ${recipe.playback.crossfade}s; }`,
  );
  lines.push(
    `  master { gain = ${recipe.output.gainDb}db; peak = ${recipe.output.peakDb}db;${recipe.output.limit ? ' limit = true;' : ''} }`,
  );
  return `ashfox 1\nsound ${recipe.id} {\n${lines.join('\n')}\n}`;
};

import assert from 'node:assert/strict';
import { compileSoundSource } from '../../src';
import { createVoiceExciter } from '../../src/exciter';
import { createVoice } from '../../src/voice';
import { random } from '../../src/random';

const RATE = 48000;

const goertzel = (pcm: Float64Array, hz: number): number => {
  const omega = (2 * Math.PI * hz) / RATE;
  const coeff = 2 * Math.cos(omega);
  let s1 = 0;
  let s2 = 0;
  for (let i = 0; i < pcm.length; i++) {
    const s0 = pcm[i]! + coeff * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  return (s1 * s1 + s2 * s2 - coeff * s1 * s2) / (pcm.length * pcm.length);
};

// 1. Exciter boosts 2.5-10 kHz harmonic presence from a 2.8 kHz fundamental without adding <600 Hz mud.
const exciter = createVoiceExciter({ amount: 1.2, freq: 2400, air: 0.7 }, RATE)!;
const frames = 9600;
const out = new Float64Array(frames);
const lr = new Float64Array(2);
for (let i = 0; i < frames; i++) {
  const x = 0.45 * Math.sin((2 * Math.PI * 2800 * i) / RATE);
  lr[0] = x;
  lr[1] = x;
  exciter(lr);
  out[i] = lr[0]!;
}
const settled = out.subarray(2400);
assert.ok(goertzel(settled, 5600) > 1e-4, 'exciter should generate 5.6 kHz 2nd harmonic');
assert.ok(goertzel(settled, 8400) > 1e-5, 'exciter should generate 8.4 kHz 3rd harmonic');
assert.ok(goertzel(settled, 250) < 1e-5, 'exciter must not leak low-end mud');

// 2. Vocal bite adds 2.5-8 kHz harmonic presence over plain vocal.
const renderVocal = (bite: number): Float64Array => {
  const v = createVoice(
    { kind: 'vocal', pitch: 180, vowels: 'aa -> ee', growl: 0.4, bite },
    RATE,
    1,
    random(601),
    random(602),
  );
  const pcm = new Float64Array(9600);
  for (let i = 0; i < 9600; i++) {
    v(i / 9599, lr);
    pcm[i] = 0.5 * (lr[0]! + lr[1]!);
  }
  return pcm;
};
const dryVocal = renderVocal(0);
const biteVocal = renderVocal(0.9);
const hfDry = goertzel(dryVocal, 3600) + goertzel(dryVocal, 4800);
const hfBite = goertzel(biteVocal, 3600) + goertzel(biteVocal, 4800);
assert.ok(hfBite > hfDry * 2.5, `vocal bite should lift >3kHz presence: ${hfBite} vs ${hfDry}`);

// 3. DSL accepts exciter block and rejects scalar shorthand.
const exciterSource = `ashfox 1
sound exciter_dsl {
  profile = ui;
  duration = 0.25s;
  seed = 3;
  voice bell : material {
    material = bell;
    pitch = 880hz;
    exciter { amount = 0.9; freq = 2600hz; air = 0.7; }
    gain { env = ad; attack = 0ms; peak = 0.9; curve = exp; }
  }
  seq s { step hit { voice = bell; at = 0ms; duration = 220ms; } }
  variants { a = 1; }
  master { gain = 0db; peak = -1.5db; limit = true; }
}`;
const compiled = compileSoundSource(exciterSource, 'exciter_dsl.ashfox');
assert.equal(compiled.length, 1);
assert.throws(
  () =>
    compileSoundSource(
      exciterSource.replace(
        'exciter { amount = 0.9; freq = 2600hz; air = 0.7; }',
        'exciter = 0.9;',
      ),
      'exciter_scalar.ashfox',
    ),
  /legacy-syntax/,
);

process.stdout.write('exciter: 4x oversampled presence/air exciter and vocal bite passed\n');

import assert from 'node:assert/strict';
import {
  compileSoundSource,
  encodeWav,
  evaluateSoundQuality,
  formatSoundGateFailure,
  measure,
  renderSoundInspectSheet,
  type SoundProduct,
} from '../../src';
import { analyzeSoundProducts } from '../../src/soundVariants';

const compileMini = (name: string, profile: string, duration: string, seed: number, body: string) =>
  compileSoundSource(
    `ashfox 1\nsound ${name} {\n  profile = ${profile}; duration = ${duration}; seed = ${seed};\n${body}\n  variants { a = 1; b = 2; }\n  master { gain = 0db; peak = -1.5db; limit = true; }\n}`,
    `${name}.ashfox`,
  );

// 1. Rich multi-layer audio impact passes >= 85 and renders deterministic 800x520 inspect sheet.
const craftedImpact = compileSoundSource(
  `ashfox 1
sound impact_demo {
  profile = impact; duration = 0.55s; sample_rate = 48000hz; channels = 2; seed = 11;
  space { preset = dry_close; mix = 4%; }
  voice thud : shockwave {
    pitch = 68hz; rise_ms = 0.3ms; duration_ms = 4.2ms; punch = 0.9; crack = 0.85; tail = 0.5;
    drive = 2.0; stereo_spread = 0.45; highpass = 35hz; lowpass = 12000hz;
    eq { low = (110hz, 2.8db); }
    gain { env = ad; attack = 0ms; peak = 1; curve = exp; }
  }
  voice grit : whoosh {
    velocity = lin(0: 0.4 -> 0.25: 2.2 -> 1: 0.25); thickness = 0.03; doppler = 0.65;
    sweep_pan = -0.5 -> 0.55; noise_tone = 0.72;
    filter : bandpass { cutoff = log(0: 6500hz -> 1: 650hz); q = 1.1; }
    drive : grit { amount = 1.8; }
    duck { by = thud; amount = 30%; release_ms = 60ms; }
    gain { env = ad; attack = 0ms; peak = 0.55; curve = exp; }
  }
  voice air : noise { color = white; highpass = 5200hz; pan = 0.2; gain { env = ad; attack = 0ms; peak = 0.45; curve = exp; } }
  seq hit {
    start = 0ms;
    step a { voice = thud; at = 0s; duration = 450ms; vary_pitch = -35cents..35cents; }
    step b { voice = grit; at = 0s; duration = 280ms; vary_duration = 90%..110%; }
    step c { voice = air; at = 0s; duration = 80ms; }
  }
  variants { base = 21; alt = 22; }
  playback = oneshot;
  master { gain = 3db; peak = -2db; punch = 35%; warmth = 15%; air = 15%; glue = 25%; width = 1.1; limit = true; }
}`,
  'impact_demo.ashfox',
);
const impactAudit = evaluateSoundQuality(craftedImpact);
assert.equal(impactAudit.passed, true, formatSoundGateFailure('impact_demo', impactAudit));
assert.ok(impactAudit.score >= 85, `expected >= 85, got ${impactAudit.score}`);
const sheet1 = renderSoundInspectSheet(craftedImpact, impactAudit);
const sheet2 = renderSoundInspectSheet(craftedImpact, impactAudit);
assert.deepEqual([sheet1.width, sheet1.height, sheet1.rgba.length], [800, 520, 800 * 520 * 4]);
assert.deepEqual(sheet1.rgba, sheet2.rgba);

const cleanMetrics = analyzeSoundProducts(craftedImpact);
assert.ok(
  cleanMetrics.ultraHighRatio < 0.04 &&
    cleanMetrics.highRatio < 0.14 &&
    cleanMetrics.tonalScreech === 0,
);
const clarity = impactAudit.pillars[1]!.metrics.find((m) => m.id === 'sound.clarity');
assert.ok(clarity && clarity.score === clarity.maxScore);

// 2. Bare sine fails spectral_non_trivial & variant_distinctness.
const bareSine = compileSoundSource(
  `ashfox 1\nsound bare_beep { profile = ui; duration = 0.5s; seed = 1; voice sine : osc { waveform = sine; pitch = 440hz; gain { env = ad; attack = 10ms; peak = 0.8; } } seq s { step n { voice = sine; at = 0s; duration = 480ms; } } variants { a = 1; b = 2; } master { gain = -6db; peak = -3db; } }`,
  'bare.ashfox',
);
const badAudit = evaluateSoundQuality(bareSine);
assert.equal(badAudit.passed, false);
assert.ok(badAudit.hardGates.some((g) => g.id === 'spectral_non_trivial' && !g.passed));
assert.ok(badAudit.hardGates.some((g) => g.id === 'variant_distinctness' && !g.passed));
assert.match(formatSoundGateFailure('bare_beep', badAudit), /failed quality gate/);

// 3. Inverted stereo fails stereo_phase; weak variant fails audible_headroom.
const inverted = Uint8Array.from(craftedImpact[0]!.wav);
const invView = new DataView(inverted.buffer, inverted.byteOffset, inverted.byteLength);
for (let i = 46; i < inverted.length; i += 4)
  invView.setInt16(i, Math.max(-32767, Math.min(32767, -invView.getInt16(i - 2, true))), true);
assert.ok(
  evaluateSoundQuality([{ ...craftedImpact[0]!, wav: inverted }, craftedImpact[1]!]).hardGates.some(
    (g) => g.id === 'stereo_phase' && !g.passed,
  ),
);
assert.ok(
  evaluateSoundQuality([
    craftedImpact[0]!,
    { ...craftedImpact[1]!, rms: 0.0014, peak: 0.01 },
  ]).hardGates.some((g) => g.id === 'audible_headroom' && !g.passed),
);

// 4. Ultrasonic screech & narrowband tonalScreech fail spectral_cleanliness.
const overlayTone = (products: readonly SoundProduct[], hz: number, amp: number, decaySec = 0.25) =>
  products.map((p) => {
    const view = new DataView(p.wav.buffer, p.wav.byteOffset, p.wav.byteLength);
    const pcm = new Float64Array(p.frames * p.channels);
    for (let i = 0; i < p.frames; i++) {
      const tone =
        amp *
        Math.sin((2 * Math.PI * hz * i) / p.sample_rate) *
        Math.exp(-i / (p.sample_rate * decaySec));
      for (let c = 0; c < p.channels; c++) {
        const idx = i * p.channels + c;
        pcm[idx] = Math.max(
          -0.98,
          Math.min(0.98, view.getInt16(44 + idx * 2, true) / 32767 + tone),
        );
      }
    }
    return { ...p, wav: encodeWav(pcm, p.sample_rate, p.channels), ...measure(pcm, p.channels) };
  });
for (const [hz, amp, decay] of [
  [15200, 0.28, 0.3],
  [14000, 0.048, 0.25],
] as const) {
  const audit = evaluateSoundQuality(overlayTone(craftedImpact, hz, amp, decay));
  assert.ok(
    !audit.passed && audit.hardGates.some((g) => g.id === 'spectral_cleanliness' && !g.passed),
  );
}

// 5. Profile-tuned highRatio, 2.5kHz harshness, delayed onset, muffled foley, squashed impact.
const brightHf = compileMini(
  'bright_hf',
  'magic',
  '0.5s',
  8,
  `  voice body : noise { color = pink; lowpass = 2400hz; gain { env = ad; attack = 8ms; peak = 0.9; curve = exp; } }
  voice shimmer : noise { color = white; filter : bandpass { cutoff = 8500hz; q = 1.2; } gain { env = ad; attack = 8ms; peak = 0.26; curve = exp; } }
  seq s { step a { voice = body; at = 0s; duration = 440ms; } step b { voice = shimmer; at = 0s; duration = 420ms; } }`,
);
assert.equal(evaluateSoundQuality(brightHf, { profile: 'creature' }).passed, false);
assert.equal(evaluateSoundQuality(brightHf, { profile: 'magic' }).passed, true);

for (const [name, profile, dur, seed, body, gate] of [
  [
    'congested_2k5',
    'ambient',
    '0.6s',
    12,
    `  voice bed : noise { color = pink; lowpass = 1000hz; gain { env = ad; attack = 15ms; peak = 0.65; curve = exp; } }
  voice honk : noise { color = white; filter : bandpass { cutoff = 2600hz; q = 8; } gain { env = ad; attack = 15ms; peak = 0.95; curve = exp; } }
  seq s { step a { voice = bed; at = 0s; duration = 550ms; } step b { voice = honk; at = 0s; duration = 520ms; } }`,
    'spectral_cleanliness',
  ],
  [
    'delayed_footstep',
    'foley',
    '0.3s',
    14,
    `  voice step : particles { texture = gravel; density = 900; pitch = 3200hz; gain { env = ad; attack = 0ms; peak = 0.9; curve = exp; } }
  seq walk { start = 10ms; step s { voice = step; at = 0ms; duration = 220ms; } }`,
    'instant_onset',
  ],
  [
    'muffled_step',
    'foley',
    '0.3s',
    15,
    `  voice thud : osc { waveform = triangle; pitch = log(0: 140hz -> 1: 75hz); lowpass = 450hz; gain { env = ad; attack = 0ms; peak = 0.95; curve = exp; } }
  seq walk { start = 0ms; step s { voice = thud; at = 0ms; duration = 220ms; } }`,
    'spectral_presence',
  ],
] as const) {
  const a = evaluateSoundQuality(compileMini(name, profile, dur, seed, body));
  assert.ok(!a.passed && a.hardGates.some((g) => g.id === gate && !g.passed), gate);
}
const squashed = compileSoundSource(
  `ashfox 1\nsound squashed_impact { profile = impact; duration = 0.4s; seed = 16; voice drone : osc { waveform = square; pitch = 160hz; highpass = 60hz; lowpass = 6500hz; gain { env = adsr; attack = 0ms; decay = 10ms; sustain = 0.95; release = 10ms; peak = 0.9; } } seq hit { start = 0ms; step a { voice = drone; at = 0ms; duration = 380ms; } } variants { a = 1; b = 2; } master { gain = 16db; peak = -1.5db; limit = true; } }`,
  'squashed_impact.ashfox',
);
assert.ok(
  evaluateSoundQuality(squashed).hardGates.some((g) => g.id === 'transient_punch' && !g.passed),
);

console.log(`sound audit calibration ok: impact=${impactAudit.score} bad=${badAudit.score}`);

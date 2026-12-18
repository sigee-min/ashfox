import assert from 'node:assert/strict';
import {
  compileSoundSource,
  evaluateSoundQuality,
  formatSoundGateFailure,
  renderSoundInspectSheet,
} from '../../src';

// 1. Rich multi-layer impact passes >= 85 and renders deterministic 800x520 inspect sheet.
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

console.log(`sound audit calibration ok: impact=${impactAudit.score} bad=${badAudit.score}`);

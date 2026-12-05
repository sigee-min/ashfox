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
import { analyzeSoundProducts } from '../../src/auditMetrics';

// 1. Rich multi-layer audio impact passes >= 85.
const craftedImpact = compileSoundSource(
  `ashfox 1
sound impact_demo {
  profile = impact;
  duration = 0.55s;
  sample_rate = 48000hz;
  channels = 2;
  seed = 11;
  space { preset = dry_close; mix = 4%; }

  voice thud : shockwave {
    pitch = 68hz;
    rise_ms = 0.3ms;
    duration_ms = 4.2ms;
    punch = 0.9;
    crack = 0.85;
    tail = 0.5;
    drive = 2.0;
    stereo_spread = 0.45;
    highpass = 35hz;
    lowpass = 12000hz;
    eq { low = (110hz, 2.8db); }
    gain { env = ad; attack = 0ms; peak = 1; curve = exp; }
  }

  voice grit : aero_whoosh {
    velocity = lin(0: 0.4 -> 0.25: 2.2 -> 1: 0.25);
    thickness = 0.03;
    doppler = 0.65;
    sweep_pan = -0.5 -> 0.55;
    noise_tone = 0.72;
    filter : bandpass { cutoff = log(0: 6500hz -> 1: 650hz); q = 1.1; }
    drive : grit { amount = 1.8; }
    duck { by = thud; amount = 30%; release_ms = 60ms; }
    gain { env = ad; attack = 0ms; peak = 0.55; curve = exp; }
  }

  voice air : noise {
    color = white;
    highpass = 5200hz;
    pan = 0.2;
    gain { env = ad; attack = 0ms; peak = 0.45; curve = exp; }
  }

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

// 2. Inspect sheet renders deterministic 800x520 RGBA.
const sheet1 = renderSoundInspectSheet(craftedImpact, impactAudit);
const sheet2 = renderSoundInspectSheet(craftedImpact, impactAudit);
assert.equal(sheet1.width, 800);
assert.equal(sheet1.height, 520);
assert.equal(sheet1.rgba.length, 800 * 520 * 4);
assert.deepEqual(sheet1.rgba, sheet2.rgba);

// 3. Static bare sine tone with identical variants fails spectral_non_trivial & variant_distinctness.
const bareSine = compileSoundSource(
  `ashfox 1
sound bare_beep {
  profile = ui;
  duration = 0.5s;
  seed = 1;
  voice sine : osc {
    waveform = sine;
    pitch = 440hz;
    gain { env = ad; attack = 10ms; peak = 0.8; }
  }
  seq s { step n { voice = sine; at = 0s; duration = 480ms; } }
  variants { a = 1; b = 2; }
  master { gain = -6db; peak = -3db; }
}`,
  'bare.ashfox',
);
const badAudit = evaluateSoundQuality(bareSine);
assert.equal(badAudit.passed, false);
assert.ok(badAudit.hardGates.some((g) => g.id === 'spectral_non_trivial' && !g.passed));
assert.ok(badAudit.hardGates.some((g) => g.id === 'variant_distinctness' && !g.passed));
assert.match(formatSoundGateFailure('bare_beep', badAudit), /failed quality gate/);

// 4. Out-of-phase inverted stereo fails stereo_phase gate cleanly.
const invertedStereo = [
  {
    ...craftedImpact[0]!,
    wav: (() => {
      const buf = Uint8Array.from(craftedImpact[0]!.wav);
      const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      for (let i = 46; i < buf.length; i += 4) {
        view.setInt16(i, Math.max(-32767, Math.min(32767, -view.getInt16(i - 2, true))), true);
      }
      return buf;
    })(),
  },
  craftedImpact[1]!,
] as const;
const phaseAudit = evaluateSoundQuality(invertedStereo);
assert.equal(phaseAudit.passed, false);
assert.ok(phaseAudit.hardGates.some((g) => g.id === 'stereo_phase' && !g.passed));

// 5. A weak non-first variant must fail audible_headroom across the exported collection.
const weakSecond = [craftedImpact[0]!, { ...craftedImpact[1]!, rms: 0.0014, peak: 0.01 }] as const;
const weakAudit = evaluateSoundQuality(weakSecond);
assert.equal(weakAudit.passed, false);
assert.ok(weakAudit.hardGates.some((g) => g.id === 'audible_headroom' && !g.passed));

// 6. Clean 4-band balanced sound has low HF ratios and zero tonalScreech.
const cleanMetrics = analyzeSoundProducts(craftedImpact);
assert.ok(
  cleanMetrics.ultraHighRatio < 0.04,
  `expected clean ultra < 4%, got ${cleanMetrics.ultraHighRatio}`,
);
assert.ok(
  cleanMetrics.highRatio < 0.14,
  `expected clean high < 14%, got ${cleanMetrics.highRatio}`,
);
assert.equal(cleanMetrics.tonalScreech, 0);
const clarityMetric = impactAudit.pillars[1]!.metrics.find((m) => m.id === 'sound.clarity');
assert.ok(clarityMetric && clarityMetric.score === clarityMetric.maxScore);

const overlayTone = (
  products: readonly SoundProduct[],
  hz: number,
  amp: number,
  decaySec = 0.25,
): readonly SoundProduct[] =>
  products.map((p) => {
    const view = new DataView(p.wav.buffer, p.wav.byteOffset, p.wav.byteLength);
    const pcm = new Float64Array(p.frames * p.channels);
    for (let i = 0; i < p.frames; i += 1) {
      const tone =
        amp *
        Math.sin((2 * Math.PI * hz * i) / p.sample_rate) *
        Math.exp(-i / (p.sample_rate * decaySec));
      for (let c = 0; c < p.channels; c += 1) {
        const idx = i * p.channels + c;
        const orig = view.getInt16(44 + idx * 2, true) / 32767;
        pcm[idx] = Math.max(-0.98, Math.min(0.98, orig + tone));
      }
    }
    const wav = encodeWav(pcm, p.sample_rate, p.channels);
    return { ...p, wav, ...measure(pcm, p.channels) };
  });

// 7. Excessive >12kHz ultrasonic energy (~25% screech) fails spectral_cleanliness.
const ultraScreech = overlayTone(craftedImpact, 15200, 0.28, 0.3);
const ultraMetrics = analyzeSoundProducts(ultraScreech);
assert.ok(
  ultraMetrics.ultraHighRatio > 0.15,
  `expected ultraHighRatio > 15%, got ${ultraMetrics.ultraHighRatio}`,
);
const ultraAudit = evaluateSoundQuality(ultraScreech);
assert.equal(ultraAudit.passed, false);
assert.equal(ultraAudit.grade, 'fail');
assert.ok(ultraAudit.hardGates.some((g) => g.id === 'spectral_cleanliness' && !g.passed));

// 8. Narrowband >3kHz tonalScreech spikes fail even when >12kHz energy is under the 8.5% cap.
const narrow14k = overlayTone(craftedImpact, 14000, 0.048, 0.25);
const narrow14kMetrics = analyzeSoundProducts(narrow14k);
assert.ok(
  narrow14kMetrics.ultraHighRatio < 0.06,
  `expected ultra < 6%, got ${narrow14kMetrics.ultraHighRatio}`,
);
assert.ok(
  narrow14kMetrics.tonalScreech > 0.35,
  `expected tonalScreech > 0.35, got ${narrow14kMetrics.tonalScreech}`,
);
const narrow14kAudit = evaluateSoundQuality(narrow14k);
assert.equal(narrow14kAudit.passed, false);
assert.ok(narrow14kAudit.hardGates.some((g) => g.id === 'spectral_cleanliness' && !g.passed));

const narrow4k2 = overlayTone(craftedImpact, 4200, 0.14, 0.25);
const narrow4k2Metrics = analyzeSoundProducts(narrow4k2);
assert.ok(
  narrow4k2Metrics.harshnessRatio < 0.42,
  `expected harsh < 42%, got ${narrow4k2Metrics.harshnessRatio}`,
);
assert.ok(
  narrow4k2Metrics.tonalScreech > 0.35,
  `expected 4.2kHz screech > 0.35, got ${narrow4k2Metrics.tonalScreech}`,
);
assert.equal(evaluateSoundQuality(narrow4k2).passed, false);

// 9. Aliasing via high-pitch sawtooth wavefolder fails spectral_cleanliness.
const aliasedFold = compileSoundSource(
  `ashfox 1
sound aliased_fold {
  profile = magic;
  duration = 0.5s;
  seed = 7;
  voice z : osc {
    waveform = saw;
    pitch = 1400hz;
    drive : fold { amount = 4.5; }
    gain { env = ad; attack = 5ms; peak = 0.9; curve = exp; }
  }
  seq s { step a { voice = z; at = 0s; duration = 420ms; } }
  variants { a = 1; b = 2; }
  master { gain = 0db; peak = -1.5db; limit = true; }
}`,
  'aliased_fold.ashfox',
);
const aliasAudit = evaluateSoundQuality(aliasedFold);
assert.equal(aliasAudit.passed, false);
assert.ok(aliasAudit.hardGates.some((g) => g.id === 'spectral_cleanliness' && !g.passed));

// 10. Excessive 6-12kHz highRatio fails and enforces profile-tuned upper bounds.
const brightHf = compileSoundSource(
  `ashfox 1
sound bright_hf {
  profile = magic;
  duration = 0.5s;
  seed = 8;
  voice body : noise { color = pink; lowpass = 2400hz; gain { env = ad; attack = 8ms; peak = 0.9; curve = exp; } }
  voice shimmer : noise { color = white; filter : bandpass { cutoff = 8500hz; q = 1.2; } gain { env = ad; attack = 8ms; peak = 0.26; curve = exp; } }
  seq s { step a { voice = body; at = 0s; duration = 440ms; } step b { voice = shimmer; at = 0s; duration = 420ms; } }
  variants { a = 1; b = 2; }
  master { gain = 0db; peak = -1.5db; limit = true; }
}`,
  'bright_hf.ashfox',
);
const brightMetrics = analyzeSoundProducts(brightHf);
assert.equal(brightMetrics.tonalScreech, 0);
assert.ok(
  brightMetrics.highRatio > 0.17 && brightMetrics.highRatio < 0.24,
  `got highRatio=${brightMetrics.highRatio}`,
);
assert.equal(evaluateSoundQuality(brightHf, { profile: 'creature' }).passed, false);
assert.equal(evaluateSoundQuality(brightHf, { profile: 'magic' }).passed, true);

const overloadedHigh = compileSoundSource(
  `ashfox 1
sound overloaded_high {
  profile = impact;
  duration = 0.5s;
  seed = 9;
  voice body : noise { color = pink; lowpass = 1200hz; gain { env = ad; attack = 5ms; peak = 0.7; curve = exp; } }
  voice hiss : noise { color = white; filter : bandpass { cutoff = 9000hz; q = 2.2; } gain { env = ad; attack = 5ms; peak = 0.95; curve = exp; } }
  seq s { step a { voice = body; at = 0s; duration = 440ms; } step b { voice = hiss; at = 0s; duration = 420ms; } }
  variants { a = 1; b = 2; }
  master { gain = 0db; peak = -1.5db; limit = true; }
}`,
  'overloaded_high.ashfox',
);
const highMetrics = analyzeSoundProducts(overloadedHigh);
assert.ok(highMetrics.highRatio > 0.25, `expected highRatio > 25%, got ${highMetrics.highRatio}`);
assert.equal(evaluateSoundQuality(overloadedHigh).passed, false);

// 11. 2.5kHz tonal congestion fails spectral_cleanliness via harshnessRatio.
const congested2k5 = compileSoundSource(
  `ashfox 1
sound congested_2k5 {
  profile = ambient;
  duration = 0.6s;
  seed = 12;
  voice bed : noise { color = pink; lowpass = 1000hz; gain { env = ad; attack = 15ms; peak = 0.65; curve = exp; } }
  voice honk : noise { color = white; filter : bandpass { cutoff = 2600hz; q = 8; } gain { env = ad; attack = 15ms; peak = 0.95; curve = exp; } }
  seq s { step a { voice = bed; at = 0s; duration = 550ms; } step b { voice = honk; at = 0s; duration = 520ms; } }
  variants { a = 1; b = 2; }
  master { gain = 0db; peak = -1.5db; limit = true; }
}`,
  'congested_2k5.ashfox',
);
const congestedMetrics = analyzeSoundProducts(congested2k5);
assert.ok(
  congestedMetrics.harshnessRatio > 0.45,
  `expected harshnessRatio > 45%, got ${congestedMetrics.harshnessRatio}`,
);
assert.equal(evaluateSoundQuality(congested2k5).passed, false);

// 12. Delayed-onset (>2ms) one-shot impact/foley/ui MUST fail instant_onset gate.
const delayedFootstep = compileSoundSource(
  `ashfox 1
sound delayed_footstep {
  profile = foley;
  duration = 0.3s;
  seed = 14;
  voice step : particles {
    texture = gravel;
    density = 900;
    pitch = 3200hz;
    gain { env = ad; attack = 0ms; peak = 0.9; curve = exp; }
  }
  seq walk { start = 10ms; step s { voice = step; at = 0ms; duration = 220ms; } }
  variants { a = 1; b = 2; }
  master { gain = 0db; peak = -1.5db; limit = true; }
}`,
  'delayed_footstep.ashfox',
);
const delayedAudit = evaluateSoundQuality(delayedFootstep);
assert.equal(delayedAudit.passed, false);
assert.ok(delayedAudit.hardGates.some((g) => g.id === 'instant_onset' && !g.passed));

// 13. Muffled (<5% >3kHz) footstep/weapon/UI MUST fail spectral_presence gate.
const muffledStep = compileSoundSource(
  `ashfox 1
sound muffled_step {
  profile = foley;
  duration = 0.3s;
  seed = 15;
  voice thud : osc {
    waveform = triangle;
    pitch = log(0: 140hz -> 1: 75hz);
    lowpass = 450hz;
    gain { env = ad; attack = 0ms; peak = 0.95; curve = exp; }
  }
  seq walk { start = 0ms; step s { voice = thud; at = 0ms; duration = 220ms; } }
  variants { a = 1; b = 2; }
  master { gain = 0db; peak = -1.5db; limit = true; }
}`,
  'muffled_step.ashfox',
);
const muffledAudit = evaluateSoundQuality(muffledStep);
assert.equal(muffledAudit.passed, false);
assert.ok(muffledAudit.hardGates.some((g) => g.id === 'spectral_presence' && !g.passed));

// 14. Over-compressed low-crest impact fails transient_punch gate.
const squashedImpact = compileSoundSource(
  `ashfox 1
sound squashed_impact {
  profile = impact;
  duration = 0.4s;
  seed = 16;
  voice drone : osc {
    waveform = square;
    pitch = 160hz;
    highpass = 60hz;
    lowpass = 6500hz;
    gain { env = adsr; attack = 0ms; decay = 10ms; sustain = 0.95; release = 10ms; peak = 0.9; }
  }
  seq hit { start = 0ms; step a { voice = drone; at = 0ms; duration = 380ms; } }
  variants { a = 1; b = 2; }
  master { gain = 16db; peak = -1.5db; limit = true; }
}`,
  'squashed_impact.ashfox',
);
const squashedAudit = evaluateSoundQuality(squashedImpact);
assert.equal(squashedAudit.passed, false);
assert.ok(squashedAudit.hardGates.some((g) => g.id === 'transient_punch' && !g.passed));

console.log(`sound audit calibration ok: impact=${impactAudit.score} bad=${badAudit.score}`);

import assert from 'node:assert/strict';
import { compileSoundSource, evaluateSoundQuality, formatSoundGateFailure } from '../../src';

import { analyzeSoundProducts } from '../../src/soundVariants';
import { random } from '../../src/random';
import { measure } from '../../src/render';
import { createShockwave } from '../../src/shockwave';

const RATE = 48000;

// 1. Sub-millisecond Friedlander N-wave onset + pitch-dropping chest slam + HF crack.
const sw = createShockwave(
  {
    kind: 'shockwave',
    pitch: 46,
    riseMs: 0.35,
    durationMs: 4.5,
    punch: 0.9,
    crack: 0.9,
    tail: 0.55,
    drive: 2.0,
    stereoSpread: 0.4,
  },
  RATE,
  24000,
  1,
  random(401),
);
const mono = new Float64Array(24000);
const lr = new Float64Array(2);
let peakIdx = 0;
let peakVal = 0;
for (let i = 0; i < 24000; i++) {
  sw(i, lr);
  const m = 0.5 * (lr[0]! + lr[1]!);
  mono[i] = m;
  if (Math.abs(m) > peakVal) {
    peakVal = Math.abs(m);
    peakIdx = i;
  }
}
assert.ok(peakVal > 0.25, `shockwave peak too low: ${peakVal}`);
assert.ok(peakIdx <= Math.round(0.002 * RATE), `shockwave peak delayed to frame ${peakIdx}`);
assert.ok(Math.abs(measure(mono).dc) < 0.01, 'shockwave DC offset should be near zero');

// 2. Compiled shockwave gun/blast recipe passes audit with <= 1ms onset and crisp >3kHz crack.
const products = compileSoundSource(
  `ashfox 1
sound shockwave_demo {
  profile = impact;
  duration = 0.45s;
  seed = 19;
  space { preset = dry_close; mix = 4%; }
  voice blast : shockwave {
    pitch = 48hz;
    rise_ms = 0.25ms;
    duration_ms = 4.2ms;
    punch = 0.92;
    crack = 0.9;
    tail = 0.55;
    drive = 2.0;
    stereo_spread = 0.35;
    highpass = 30hz;
    exciter { amount = 0.85; freq = 3000hz; air = 0.7; }
    gain { env = ad; attack = 0ms; peak = 1.0; curve = exp; }
  }
  seq fire {
    start = 0ms;
    step hit { voice = blast; at = 0ms; duration = 420ms; vary_pitch = -25cents..25cents; }
  }
  variants { a = 1; b = 2; }
  master { target = -15lufs; peak = -1.5db; punch = 40%; glue = 18%; limit = true; }
}`,
  'shockwave_demo.ashfox',
);
const metrics = analyzeSoundProducts(products);
assert.ok(metrics.onsetSeconds <= 0.001, `expected <= 1ms onset, got ${metrics.onsetSeconds}`);
assert.ok(metrics.presence3kRatio >= 0.06, `expected >= 6% >3kHz, got ${metrics.presence3kRatio}`);
const audit = evaluateSoundQuality(products);
assert.equal(audit.passed, true, formatSoundGateFailure('shockwave_demo', audit));

// 3. Parser routes `drive = <num>` inside `: shockwave` into source.drive and alters chest punch.
const renderShockwaveDrive = (drive: number) =>
  compileSoundSource(
    `ashfox 1
sound shockwave_drive_${String(drive).replace('.', '_')} {
  profile = impact;
  duration = 0.35s;
  seed = 7;
  space { preset = dry_close; mix = 4%; }
  voice blast : shockwave {
    pitch = 52hz;
    rise_ms = 0.25ms;
    duration_ms = 4.2ms;
    punch = 0.95;
    crack = 0.75;
    tail = 0.35;
    drive = ${drive};
    highpass = 30hz;
    gain { env = ad; attack = 0ms; peak = 1.0; curve = exp; }
  }
  seq fire {
    start = 0ms;
    step hit { voice = blast; at = 0ms; duration = 300ms; }
  }
  variants { a = 1; b = 2; }
  master { target = -16lufs; peak = -1.5db; punch = 35%; limit = true; }
}`,
    `shockwave_drive_${drive}.ashfox`,
  );
const swLowDrive = renderShockwaveDrive(0.2);
const swHighDrive = renderShockwaveDrive(3.5);
assert.notEqual(
  Buffer.compare(Buffer.from(swLowDrive[0]!.wav), Buffer.from(swHighDrive[0]!.wav)),
  0,
  'shockwave source.drive must measurably affect synthesized DSP output',
);

process.stdout.write('shockwave: sub-ms Friedlander N-wave, chest punch, and audit gates passed\n');

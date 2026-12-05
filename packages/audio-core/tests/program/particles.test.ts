import assert from 'node:assert/strict';
import {
  PARTICLE_TEXTURES,
  compileSoundSource,
  evaluateSoundQuality,
  formatSoundGateFailure,
} from '../../src';
import { analyzeSoundProducts } from '../../src/auditMetrics';
import { createParticles } from '../../src/particles';
import { random } from '../../src/random';
import { measure } from '../../src/render';

const RATE = 48000;

// 1. All 6 particle textures emit deterministic, instant-onset stereo micro-impulses.
for (const texture of PARTICLE_TEXTURES) {
  const p = createParticles(
    {
      kind: 'particles',
      texture,
      density: 650,
      impulseMs: 1.1,
      burstiness: 0.6,
      crispness: 0.8,
      stereoWidth: 0.7,
    },
    RATE,
    12000,
    1,
    random(501),
  );
  const mono = new Float64Array(12000);
  const lr = new Float64Array(2);
  let sideSq = 0;
  for (let i = 0; i < 12000; i++) {
    p(i, lr);
    mono[i] = 0.5 * (lr[0]! + lr[1]!);
    sideSq += (0.5 * (lr[0]! - lr[1]!)) ** 2;
  }
  const stats = measure(mono);
  assert.ok(stats.peak > 0.05, `${texture} peak too low: ${stats.peak}`);
  assert.ok(
    Math.abs(mono[0]!) > 1e-3 || Math.abs(mono[1]!) > 1e-3,
    `${texture} must snap at sample 0`,
  );
  assert.ok(Math.sqrt(sideSq / 12000) > 1e-4, `${texture} should emit stereo spread`);
}

// 2. Compiled impulse_burst alias foley footsteps pass instant onset & >3kHz presence gates.
const steps = compileSoundSource(
  `ashfox 1
sound particles_demo {
  profile = foley;
  duration = 0.35s;
  seed = 31;
  space { preset = dry_close; mix = 4%; }
  voice grit : impulse_burst {
    texture = gravel;
    density = 850;
    impulse_ms = 1.2ms;
    pitch = 3400hz;
    spread = 0.8;
    burstiness = 0.7;
    crispness = 0.85;
    stereo_width = 0.7;
    highpass = 380hz;
    drive : tape { amount = 1.6; }
    gain { env = ad; attack = 0ms; peak = 0.95; curve = exp; }
  }
  voice thud : shockwave {
    pitch = 85hz;
    rise_ms = 0.3ms;
    duration_ms = 3.5ms;
    punch = 0.7;
    crack = 0.55;
    tail = 0.2;
    highpass = 55hz;
    gain { env = ad; attack = 0ms; peak = 0.65; curve = exp; }
  }
  seq walk {
    start = 0ms;
    step g { voice = grit; at = 0ms; duration = 180ms; vary_pitch = -45cents..45cents; }
    step t { voice = thud; at = 0ms; duration = 140ms; vary_pitch = -35cents..35cents; }
  }
  variants { a = 11; b = 12; }
  master { target = -17lufs; peak = -1.5db; punch = 25%; glue = 20%; limit = true; }
}`,
  'particles_demo.ashfox',
);
const m = analyzeSoundProducts(steps);
assert.ok(m.onsetSeconds <= 0.001, `expected <= 1ms onset, got ${m.onsetSeconds}`);
assert.ok(m.presence3kRatio >= 0.06, `expected >= 6% >3kHz, got ${m.presence3kRatio}`);
const audit = evaluateSoundQuality(steps);
assert.equal(audit.passed, true, formatSoundGateFailure('particles_demo', audit));

process.stdout.write(
  'particles: all 6 Poisson micro-impulse textures and impulse_burst alias passed\n',
);

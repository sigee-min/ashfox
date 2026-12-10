import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createVoiceFxRack } from '../../src/fx';
import { applyMasterBus } from '../../src/master';
import { createMaterial } from '../../src/material';
import { random } from '../../src/random';
import { measure } from '../../src/render';
import { encodeWav } from '../../src/wav';
import { createWhoosh } from '../../src/whoosh';

const RATE = 48000;

const goertzelPower = (pcm: Float64Array, hz: number, start = 0, end = pcm.length): number => {
  const omega = (2 * Math.PI * hz) / RATE;
  const coeff = 2 * Math.cos(omega);
  let s1 = 0;
  let s2 = 0;
  const count = Math.max(1, end - start);
  for (let i = start; i < end; i++) {
    const s0 = pcm[i]! + coeff * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  return (s1 * s1 + s2 * s2 - coeff * s1 * s2) / (count * count);
};

// 1. 4x oversampled tube/grit/fold drives suppress high-frequency aliasing while adding in-band harmonics.
const hfFrames = 9600;
const hfSine = Float64Array.from(
  { length: hfFrames },
  (_, i) => 0.85 * Math.sin((2 * Math.PI * 7500 * i) / RATE),
);
const lr = new Float64Array(2);
for (const mode of ['tube', 'grit', 'fold'] as const) {
  const rack = createVoiceFxRack(
    { eq: undefined, drive: { amount: 3.5, mode }, fx: undefined },
    RATE,
  );
  const out = new Float64Array(hfFrames);
  for (let i = 0; i < hfFrames; i++) {
    lr[0] = hfSine[i]!;
    lr[1] = hfSine[i]!;
    rack.applyEqAndDrive(lr);
    out[i] = lr[0]!;
  }
  const settled = out.subarray(2400);
  const fund = goertzelPower(settled, 7500);
  const alias4500 = goertzelPower(settled, 4500);
  const alias10500 = goertzelPower(settled, 10500);
  const alias13500 = goertzelPower(settled, 13500);
  assert.ok(fund > 1e-3, `${mode} lost 7.5 kHz fundamental`);
  assert.ok(alias4500 < fund * 1e-4, `${mode} aliased into 4.5 kHz: ${alias4500 / fund}`);
  assert.ok(alias10500 < fund * 1e-4, `${mode} aliased into 10.5 kHz: ${alias10500 / fund}`);
  assert.ok(alias13500 < fund * 1e-4, `${mode} aliased into 13.5 kHz: ${alias13500 / fund}`);
  assert.ok(Math.abs(measure(settled).dc) < 1e-3, `${mode} left DC offset`);
}

// PCM16 hashes from the separate drive and exciter implementations, at both cutoff regimes.
const drivePcmHashes = {
  tape: 'b223cbdffb81ad53305d8de73adf3d8f69fab175ddc2d55cb76487432c268ee9',
  tube: '641cc368fa7c475afab41e5ad0e2e4dad9630f6b3171954e2c1c77f55f249979',
  grit: 'd2672281d93784da96ff9338ab7b01916ed5f56a0bf5655d20bc548084989109',
  fold: 'b10df388f2a8cc8c4eed55b860dca26106bdeadc2f1d92a51d72ed33fd3ad97f',
} as const;
const oversampledPcmHash = (voice: Parameters<typeof createVoiceFxRack>[0]): string => {
  const hash = createHash('sha256');
  for (const rate of [24000, RATE]) {
    const pcm = new Float64Array(512);
    for (let frame = 0; frame < pcm.length / 2; frame += 1) {
      pcm[frame * 2] = (((frame * 17) % 31) - 15) / 64;
      pcm[frame * 2 + 1] = frame < 32 ? 0 : (((frame * 11) % 23) - 11) / 48;
    }
    createVoiceFxRack(voice, rate).applyAll(pcm, 2);
    hash.update(encodeWav(pcm, rate, 2).subarray(44));
  }
  return hash.digest('hex');
};
for (const mode of ['tape', 'tube', 'grit', 'fold'] as const) {
  assert.equal(
    oversampledPcmHash({ drive: { amount: 2.75, mode } }),
    drivePcmHashes[mode],
    `${mode} drive PCM16 changed`,
  );
}
assert.equal(
  oversampledPcmHash({ exciter: { amount: 1.2, freq: 2400, air: 0.7 } }),
  '9ff90ca2ab2aabeadf6582d970d2ecbfeab577f08f05e88457254875a7bfbe7c',
  'exciter PCM16 changed',
);

// 2. Whoosh hard-cut: aerodynamic ceiling <= 4.2 kHz, no 20 kHz screech, and 80-240 Hz sub-air weight.
const whooshFrames = 24000;
const whooshSynth = createWhoosh(
  { kind: 'whoosh', velocity: 2.5, thickness: 0.01, doppler: 0.7, noiseTone: 0.4 },
  RATE,
  whooshFrames,
  1,
  random(701),
);
const whooshMono = new Float64Array(whooshFrames);
for (let i = 0; i < whooshFrames; i++) {
  whooshSynth(i, lr);
  whooshMono[i] = 0.5 * (lr[0]! + lr[1]!);
}
const subBodyPower =
  goertzelPower(whooshMono, 110, 2400) +
  goertzelPower(whooshMono, 160, 2400) +
  goertzelPower(whooshMono, 210, 2400);
const vortexPower =
  goertzelPower(whooshMono, 2400, 2400) +
  goertzelPower(whooshMono, 3200, 2400) +
  goertzelPower(whooshMono, 3800, 2400);
const ultraPower =
  goertzelPower(whooshMono, 14000, 2400) +
  goertzelPower(whooshMono, 18000, 2400) +
  goertzelPower(whooshMono, 20160, 2400);
assert.ok(subBodyPower > 1e-4, `expected 80-240 Hz sub-air body, got ${subBodyPower}`);
assert.ok(
  vortexPower > ultraPower * 50,
  `whoosh leaked HF screech: ${ultraPower} vs ${vortexPower}`,
);

// 3. Material plate hard-cut: crisp metallic transient with damped HF and fade-out by 14 kHz.
const steelFrames = 24000;
const steelSynth = createMaterial(
  {
    kind: 'material',
    material: 'steel',
    pitch: 440,
    modes: 24,
    hardness: 0.85,
    brightness: 0.9,
    damping: 0.2,
  },
  steelFrames,
  1,
  random(802),
);
const steelMono = new Float64Array(steelFrames);
for (let i = 0; i < steelFrames; i++) {
  steelSynth(i, lr);
  steelMono[i] = 0.5 * (lr[0]! + lr[1]!);
}
assert.ok(measure(steelMono).peak > 0.02, 'steel impact should stay crisp');
const steelBodyTail =
  goertzelPower(steelMono, 440, 3600, 18000) + goertzelPower(steelMono, 1210, 3600, 18000);
const steelHfTail =
  goertzelPower(steelMono, 11500, 3600, 18000) +
  goertzelPower(steelMono, 14500, 3600, 18000) +
  goertzelPower(steelMono, 17500, 3600, 18000);
const steelAbove14k =
  goertzelPower(steelMono, 14500) +
  goertzelPower(steelMono, 16500) +
  goertzelPower(steelMono, 19000);
assert.ok(
  steelHfTail < steelBodyTail * 0.01,
  `steel should damp 10-20 kHz tail ringing: ${steelHfTail} vs ${steelBodyTail}`,
);
assert.ok(
  steelAbove14k < goertzelPower(steelMono, 440) * 1e-3,
  `steel modes >= 14 kHz should be faded out: ${steelAbove14k}`,
);

// 4. Master bus: Dynamic De-Harsh (3.5-10 kHz), constrained 8-12 kHz air, and 15-16 kHz ultrasonic ceiling.
const bodyAndSpike = Float64Array.from({ length: RATE }, (_, i) => {
  const body = 0.32 * Math.sin((2 * Math.PI * 330 * i) / RATE);
  const spike = i >= 12000 && i < 24000 ? 0.55 * Math.sin((2 * Math.PI * 6000 * i) / RATE) : 0;
  return body + spike;
});
const deHarshOut = applyMasterBus(bodyAndSpike, { gainDb: 0, peakDb: -0.5 }, 1, RATE);
const rawSpike6k = goertzelPower(bodyAndSpike, 6000, 14400, 23500);
const masteredSpike6k = goertzelPower(deHarshOut, 6000, 14400, 23500);
const rawBody330 = goertzelPower(bodyAndSpike, 330, 14400, 23500);
const masteredBody330 = goertzelPower(deHarshOut, 330, 14400, 23500);
const spikeAttenDb = 10 * Math.log10(rawSpike6k / masteredSpike6k);
const bodyShiftDb = Math.abs(10 * Math.log10(masteredBody330 / rawBody330));
assert.ok(
  spikeAttenDb >= 3.5 && spikeAttenDb <= 6.5,
  `expected 3.5-6.5 dB dynamic de-harsh on 6 kHz spike, got ${spikeAttenDb.toFixed(2)} dB`,
);
assert.ok(bodyShiftDb < 0.5, `de-harsh should preserve 330 Hz body, shifted ${bodyShiftDb} dB`);

const rng = random(903);
const white = Float64Array.from({ length: RATE }, () => (rng() * 2 - 1) * 0.35);
const airPos = applyMasterBus(white, { gainDb: 0, peakDb: -0.5, air: 1 }, 1, RATE);
const airNeg = applyMasterBus(white, { gainDb: 0, peakDb: -0.5, air: -1 }, 1, RATE);
const airDiff4kDb = 10 * Math.log10(goertzelPower(airPos, 4000) / goertzelPower(airNeg, 4000));
const airDiff10kDb = 10 * Math.log10(goertzelPower(airPos, 10000) / goertzelPower(airNeg, 10000));
assert.ok(airDiff4kDb < 2.0, `air shelf should not boost 4 kHz harshness, diff ${airDiff4kDb} dB`);
assert.ok(airDiff10kDb > 6.0, `air shelf should shape 10 kHz air, diff ${airDiff10kDb} dB`);

const ultraTone = Float64Array.from(
  { length: 9600 },
  (_, i) => 0.4 * Math.sin((2 * Math.PI * 20500 * i) / RATE),
);
const ultraOut = applyMasterBus(ultraTone, { gainDb: 0, peakDb: -0.5, air: 1 }, 1, RATE);
const ultraDropDb =
  10 * Math.log10(goertzelPower(ultraTone, 20500, 2400) / goertzelPower(ultraOut, 20500, 2400));
assert.ok(
  ultraDropDb > 6.0,
  `expected > 6 dB ultrasonic rolloff at 20.5 kHz, got ${ultraDropDb} dB`,
);

process.stdout.write(
  'dsphardcut: 4x oversampled drives, bounded whoosh + sub-air body, <14kHz damped steel, and master de-harsh + ultrasonic ceiling passed\n',
);

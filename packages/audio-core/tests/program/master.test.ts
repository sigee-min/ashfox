import assert from 'node:assert/strict';
import { compileSoundRecipe } from '../../src';
import { analyzeSingleProduct } from '../../src/auditMetrics';
import { measureLufs } from '../../src/loudness';
import { applyMasterBus } from '../../src/master';
import { random } from '../../src/random';
import { master, measure } from '../../src/render';
import { fixture } from './fixture';

const RATE = 48000;
const base0 = fixture();

const goertzelPower = (pcm: Float64Array, hz: number, stride = 1, chOffset = 0): number => {
  const omega = (2 * Math.PI * hz) / RATE;
  const coeff = 2 * Math.cos(omega);
  let s1 = 0;
  let s2 = 0;
  let count = 0;
  for (let i = chOffset; i < pcm.length; i += stride) {
    const s0 = pcm[i]! + coeff * s1 - s2;
    s2 = s1;
    s1 = s0;
    count++;
  }
  return (s1 * s1 + s2 * s2 - coeff * s1 * s2) / Math.max(1, count * count);
};

// 1. DC blocker strips constant DC offset after settle (< 1e-4).
const dcInput = Float64Array.from(
  { length: RATE },
  (_, i) => 0.35 + 0.25 * Math.sin((2 * Math.PI * 440 * i) / RATE),
);
const dcCleaned = applyMasterBus(dcInput, { gainDb: 0, peakDb: -0.5 }, 1, RATE);
assert.ok(Math.abs(measure(dcCleaned.subarray(4800)).dc) < 1e-4, 'DC offset should be stripped');

// 2. Punch increases onset-to-body ratio.
const transient = new Float64Array(RATE / 2);
for (let i = 0; i < transient.length; i++) {
  const amp = i < 2400 ? 0.45 : 0.15;
  transient[i] = amp * Math.sin((2 * Math.PI * 300 * i) / RATE);
}
const flatMaster = applyMasterBus(transient, { gainDb: 0, peakDb: -0.5, punch: 0 }, 1, RATE);
const punchyMaster = applyMasterBus(transient, { gainDb: 0, peakDb: -0.5, punch: 0.9 }, 1, RATE);
const onsetBodyRatio = (pcm: Float64Array): number =>
  measure(pcm.subarray(200, 1800)).rms / measure(pcm.subarray(8000, 22000)).rms;
assert.ok(onsetBodyRatio(punchyMaster) > onsetBodyRatio(flatMaster) * 1.15);

// 3. Warmth & Air tilt low and high spectrum accurately.
const rng = random(808);
const white = Float64Array.from({ length: RATE }, () => rng() * 2 - 1);
const warmHi = applyMasterBus(white, { gainDb: 0, peakDb: -0.5, warmth: 1 }, 1, RATE);
const warmLo = applyMasterBus(white, { gainDb: 0, peakDb: -0.5, warmth: -1 }, 1, RATE);
assert.ok(goertzelPower(warmHi, 90) > goertzelPower(warmLo, 90) * 3);

const airHi = applyMasterBus(white, { gainDb: 0, peakDb: -0.5, air: 1 }, 1, RATE);
const airLo = applyMasterBus(white, { gainDb: 0, peakDb: -0.5, air: -1 }, 1, RATE);
assert.ok(goertzelPower(airHi, 10000) > goertzelPower(airLo, 10000) * 3);

// 4. Glue compresses loud dynamics smoothly.
const glued = applyMasterBus(transient, { gainDb: 0, peakDb: -0.5, glue: 0.9 }, 1, RATE);
assert.ok(onsetBodyRatio(glued) < onsetBodyRatio(flatMaster));

// 5. Width narrows (0) to mono and widens (1.3) highs while keeping <=150Hz bass mono.
const stereoTest = new Float64Array(RATE * 2);
for (let i = 0; i < RATE; i++) {
  const bassMid = 0.35 * Math.sin((2 * Math.PI * 50 * i) / RATE);
  const bassSide = 0.25 * Math.cos((2 * Math.PI * 50 * i) / RATE);
  const highSide = 0.2 * Math.sin((2 * Math.PI * 2500 * i) / RATE);
  stereoTest[i * 2] = bassMid + bassSide + highSide;
  stereoTest[i * 2 + 1] = bassMid - bassSide - highSide;
}
const monoOut = applyMasterBus(stereoTest, { gainDb: 0, peakDb: -0.5, width: 0 }, 2, RATE);
for (let i = 0; i < RATE; i++) assert.equal(monoOut[i * 2], monoOut[i * 2 + 1]);

const unityOut = applyMasterBus(stereoTest, { gainDb: 0, peakDb: -0.5, width: 1 }, 2, RATE);
const wideOut = applyMasterBus(stereoTest, { gainDb: 0, peakDb: -0.5, width: 1.3 }, 2, RATE);
const sideBuf = (pcm: Float64Array): Float64Array =>
  Float64Array.from({ length: RATE }, (_, i) => 0.5 * (pcm[i * 2]! - pcm[i * 2 + 1]!));
const rawSide = sideBuf(stereoTest);
const wideSide = sideBuf(wideOut);
const unitySide = sideBuf(unityOut);
assert.ok(
  goertzelPower(wideSide.subarray(4800), 50) < goertzelPower(rawSide.subarray(4800), 50) * 0.3,
  'bass <= 150 Hz side should be attenuated toward mono even at width=1.3',
);
assert.ok(
  goertzelPower(wideSide.subarray(4800), 2500) >
    goertzelPower(unitySide.subarray(4800), 2500) * 1.5,
  'high stereo side should widen at width=1.3',
);

// 6. targetLufs steers integrated loudness cleanly.
const tone = Float64Array.from(
  { length: RATE },
  (_, i) => 0.1 * Math.sin((2 * Math.PI * 1000 * i) / RATE),
);
const quietLufs = master(tone, { gainDb: 0, peakDb: -0.5, targetLufs: -24 }, 1, RATE);
const loudLufs = master(tone, { gainDb: 0, peakDb: -0.5, targetLufs: -14 }, 1, RATE);
const lufsRatioDb = 20 * Math.log10(measure(loudLufs).rms / measure(quietLufs).rms);
assert.ok(Math.abs(lufsRatioDb - 10) < 0.25, `expected ~10 dB difference, got ${lufsRatioDb}`);

// 6b. One BS.1770 authority. (i) A short one-shot in a long silent buffer: the
// gated audit must read the same loudness the master leveled to, not a value
// diluted by the silent tail. (ii) A dense, heavily limited signal: the
// delivered post-limiter PCM, not the pre-limiter signal, lands on target.
// (iii) An unreachable target or a gain/target mix fails instead of drifting.
const blip = compileSoundRecipe({
  ...base0,
  duration: 2.5,
  sequences: [
    {
      ...base0.sequences[0]!,
      steps: [{ ...base0.sequences[0]!.steps[0]!, duration: 0.08 }],
    },
  ],
  output: { gainDb: 0, peakDb: -1, targetLufs: -16, limit: true },
});
const blipAudit = analyzeSingleProduct(blip[0]!).lufs;
assert.ok(Math.abs(blipAudit + 16) <= 1, `audit reads ${blipAudit} LUFS for a -16 LUFS blip`);
const dense = new Float64Array(RATE * 2);
const denseRng = random(4242);
for (let i = 0; i < dense.length; i += 1) dense[i] = 0.5 * (denseRng() * 2 - 1);
const denseOut = master(dense, { gainDb: 0, peakDb: -3, targetLufs: -7, limit: true }, 1, RATE);
const denseLufs = measureLufs(denseOut, 1, RATE);
assert.ok(Math.abs(denseLufs + 7) <= 1, `post-limiter loudness ${denseLufs} misses -7 LUFS`);
assert.throws(
  () => master(dense, { gainDb: 0, peakDb: -12, targetLufs: -3, limit: true }, 1, RATE),
  /misses target -3 LUFS/,
);
assert.throws(
  () => compileSoundRecipe({ ...base0, output: { gainDb: 3, peakDb: -1, targetLufs: -14 } }),
  /gain cannot be combined with target/,
);

// 7. limit: true strictly holds decoded PCM16 peak <= ceiling even under gainDb = 18.
const base = base0;
const hot = { ...base, output: { gainDb: 18, peakDb: -1, limit: true } };
const ceiling = 10 ** (-1 / 20);
const products = compileSoundRecipe(hot);
assert.ok(products[0]!.peak <= ceiling, `peak ${products[0]!.peak} exceeded ${ceiling}`);
assert.throws(
  () => compileSoundRecipe({ ...base, output: { gainDb: 18, peakDb: -1, limit: false } }),
  /lower gainDb/,
);

// 8. Loop mastering preserves periodic filter state without boundary discontinuity.
const loopFrames = Math.round(0.58 * RATE);
const sineLoop = Float64Array.from(
  { length: loopFrames },
  (_, i) => 0.7 * Math.sin((2 * Math.PI * 50 * i) / RATE),
);
const masteredLoop = master(sineLoop, { gainDb: 0, peakDb: -1, limit: true }, 1, RATE, true);
assert.ok(
  measure(masteredLoop, 1).seamDelta < 0.02,
  `loop seam jumped after mastering: ${measure(masteredLoop, 1).seamDelta}`,
);

// 9. True-peak limiter detects and attenuates 12 kHz pi/4 intersample peaks exceeding peakDb.
const hfFrames = Math.round(0.2 * RATE);
const hfHot = Float64Array.from(
  { length: hfFrames },
  (_, i) => 1.2 * Math.sin((2 * Math.PI * 12000 * i) / RATE + Math.PI / 4),
);
const hfCeiling = 10 ** (-0.5 / 20);
const hfLimited = master(hfHot, { gainDb: 0, peakDb: -0.5, limit: true }, 1, RATE, false);
assert.ok(
  measure(hfLimited, 1).peak <= hfCeiling,
  `expected sample peak attenuation <= ${hfCeiling}, got ${measure(hfLimited, 1).peak}`,
);
let measuredTruePeak = 0;
for (const frac of [0.25, 0.5, 0.75]) {
  const weights = Array.from({ length: 12 }, (_, t) => {
    const x = t - 5 - frac;
    const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
    const u = (t + 0.5) / 12;
    return sinc * (0.42 - 0.5 * Math.cos(2 * Math.PI * u) + 0.08 * Math.cos(4 * Math.PI * u));
  });
  const wSum = weights.reduce((a, b) => a + b, 0);
  for (let i = 100; i < hfFrames - 100; i++) {
    let val = 0;
    for (let t = 0; t < 12; t++) val += (hfLimited[i + t - 5]! * weights[t]!) / wSum;
    measuredTruePeak = Math.max(measuredTruePeak, Math.abs(val));
  }
}
assert.ok(
  measuredTruePeak <= hfCeiling,
  `reconstructed 4x intersample peak ${measuredTruePeak} exceeded ceiling ${hfCeiling}`,
);

process.stdout.write(
  'master: DC blocker, punch, warmth/air EQ, glue, bass-mono width, targetLufs, loop continuity, true-peak & PCM16 limiter passed\n',
);

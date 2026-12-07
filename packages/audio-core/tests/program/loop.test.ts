import assert from 'node:assert/strict';
import { bakeLoop } from '../../src/loop';
import { compileSoundSource } from '../../src';
import { readRecipe } from '../../src/read';
import { fixture, native } from './fixture';
const input = Float64Array.from({ length: 20 }, (_, i) => i);
const output = bakeLoop(input, {
  kind: 'loop',
  start: 2 / 48000,
  end: 18 / 48000,
  crossfade: 4 / 48000,
});
assert.deepEqual([...output.slice(0, 8)], [6, 7, 8, 9, 10, 11, 12, 13]);
assert.equal(output[8], 14);
assert.equal(output[11], 5);
{
  const rho =
    (14 * 2 + 15 * 3 + 16 * 4 + 17 * 5) /
    Math.sqrt((14 ** 2 + 15 ** 2 + 16 ** 2 + 17 ** 2) * (2 ** 2 + 3 ** 2 + 4 ** 2 + 5 ** 2));
  const w = 7 / 27,
    norm = Math.sqrt(1 - 2 * (1 - rho) * (1 - w) * w);
  assert.ok(Math.abs(output[9] - ((1 - w) * 15 + w * 3) / norm) < 1e-12);
}
// Decorrelated material keeps its level across the seam (equal-power, no ~3 dB dip).
{
  let state = 0x2545f491;
  const noise = Float64Array.from({ length: 48000 }, () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000 - 0.5;
  });
  const baked = bakeLoop(noise, { kind: 'loop', start: 0, end: 1, crossfade: 0.1 });
  const rms = (from: number, to: number) => {
    let sum = 0;
    for (let i = from; i < to; i += 1) sum += baked[i]! ** 2;
    return Math.sqrt(sum / (to - from));
  };
  const seamCentre = baked.length - 2400;
  const seamDb = 20 * Math.log10(rms(seamCentre - 960, seamCentre + 960) / rms(4800, 33600));
  assert.ok(Math.abs(seamDb) < 0.6, `seam level ${seamDb.toFixed(2)} dB`);
}
const base = fixture();
const loop = {
  ...base,
  duration: 5,
  sequences: [{ ...base.sequences[0], steps: [{ ...base.sequences[0].steps[0], duration: 5 }] }],
  voices: [{ ...base.voices[0], gain: 0.5 }],
  playback: { kind: 'loop' as const, start: 0.4, end: 4.4, crossfade: 0.08 },
};
const products = compileSoundSource(native(loop), 'loop.ashfox');
for (const p of products) {
  assert.equal(p.frames, 188160);
  assert.equal(p.rawFrames, 240000);
  assert.deepEqual(p.playback, { kind: 'loop', startFrame: 0, endFrame: 188160 });
}
assert.throws(
  () => readRecipe({ ...loop, playback: { ...loop.playback, crossfade: 0 } }),
  /crossfade/,
);
assert.throws(
  () =>
    readRecipe({
      ...loop,
      sequences: [
        { ...loop.sequences[0], start: 1, steps: [{ ...base.sequences[0].steps[0], duration: 1 }] },
      ],
    }),
  /zero endpoint/,
);
assert.deepEqual(
  bakeLoop(new Float64Array(4800).fill(0.5), {
    kind: 'loop',
    start: 0,
    end: 0.1,
    crossfade: 0.002,
  }),
  new Float64Array(4704).fill(0.5),
);
process.stdout.write(
  'loop: exact vector/origin, correlated gain, decorrelated equal-power seam, output frame count/playback and internal envelopes passed\n',
);

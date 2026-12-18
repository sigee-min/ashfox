import assert from 'node:assert/strict';
import {
  decodeCanonicalPcm16Samples,
  decodeCanonicalPcm16Wav,
  downmixWavToMono,
  encodeWav,
  inspectWav,
} from '../../src';
import { measureLufs } from '../../src/loudness';
import { random } from '../../src/random';

const RATE = 48000;
const decode = decodeCanonicalPcm16Samples;
const peakOf = (pcm: Float64Array): number => pcm.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
const checkDownmix = (stereoWav: Uint8Array, label: string): void => {
  const source = decode(stereoWav);
  const mono = decode(downmixWavToMono(stereoWav));
  assert.equal(mono.channels, 1, `${label}: downmix must be mono`);
  const want = measureLufs(source.pcm, 2, RATE);
  const got = measureLufs(mono.pcm, 1, RATE);
  assert.ok(Math.abs(got - want) <= 1, `${label}: mono ${got} LUFS vs stereo ${want} LUFS`);
  assert.ok(peakOf(mono.pcm) <= peakOf(source.pcm), `${label}: mono exceeds source peak`);
};

const hitRng = random(7);
const centered = new Float64Array(RATE * 2 * 2);
for (let i = 0; i < RATE * 2; i += 1) {
  centered[i * 2] = centered[i * 2 + 1] = 0.89 * (hitRng() * 2 - 1) * Math.exp(-(i % 12000) / 1500);
}
checkDownmix(encodeWav(centered, RATE, 2), 'centered');

const rng = random(99);
const wide = new Float64Array(RATE * 2);
for (let i = 0; i < wide.length; i += 1) wide[i] = 0.12 * (rng() + rng() + rng() + rng() - 2);
checkDownmix(encodeWav(wide, RATE, 2), 'decorrelated');

const monoWav = encodeWav(wide.subarray(0, RATE), RATE, 1);
assert.equal(downmixWavToMono(monoWav), monoWav, 'mono input passes through');

// Cancelled phase and unachievable loudness fail closed; silence passes cleanly.
const opposed = new Float64Array(RATE * 2);
for (let i = 0; i < RATE; i += 1) {
  const s = Math.round(9000 * Math.sin((2 * Math.PI * (i % 48)) / 48)) / 32767;
  opposed[i * 2] = s;
  opposed[i * 2 + 1] = -s;
}
assert.throws(
  () => downmixWavToMono(encodeWav(opposed, RATE, 2)),
  /delivered signal has no measurable loudness/,
);
const silence = decode(downmixWavToMono(encodeWav(new Float64Array(RATE * 2), RATE, 2)));
assert.equal(silence.channels, 1);
assert.equal(peakOf(silence.pcm), 0);

const truncatedWav = monoWav.subarray(0, monoWav.length - 8);
assert.ok(inspectWav(truncatedWav).declaredDataSize > inspectWav(truncatedWav).dataSize);
assert.throws(() => decodeCanonicalPcm16Wav(truncatedWav), /Expected 48 kHz/);

process.stdout.write('downmix: loudness-matched mono under the source peak passed\n');

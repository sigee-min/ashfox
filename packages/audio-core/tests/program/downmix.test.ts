import assert from 'node:assert/strict';
import {
  compileSoundSource,
  decodeCanonicalPcm16Samples,
  decodeCanonicalPcm16Wav,
  downmixWavToMono,
  encodeWav,
  inspectWav,
} from '../../src';
import { measureLufs } from '../../src/loudness';
import { envelope, fixture, native } from './fixture';
import { random } from '../../src/random';

// Java pack mono downmix keeps the stereo master's loudness under its peak, for
// both correlated (centered) and decorrelated material, and fails loudly when
// it cannot instead of shipping a quieter file.
const RATE = 48000;
const decode = decodeCanonicalPcm16Samples;
const peakOf = (pcm: Float64Array): number => pcm.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
const checkDownmix = (stereoWav: Uint8Array, label: string): void => {
  const source = decode(stereoWav);
  assert.equal(source.channels, 2);
  const mono = decode(downmixWavToMono(stereoWav));
  assert.equal(mono.channels, 1, `${label}: downmix must be mono`);
  const want = measureLufs(source.pcm, 2, RATE);
  const got = measureLufs(mono.pcm, 1, RATE);
  assert.ok(Math.abs(got - want) <= 1, `${label}: mono ${got} LUFS vs stereo ${want} LUFS`);
  assert.ok(peakOf(mono.pcm) <= peakOf(source.pcm), `${label}: mono exceeds the source peak`);
};

const hitRng = random(7);
const centered = new Float64Array(RATE * 2 * 2);
for (let i = 0; i < RATE * 2; i += 1) {
  const hit = (hitRng() * 2 - 1) * Math.exp(-(i % 12000) / 1500);
  centered[i * 2] = centered[i * 2 + 1] = 0.89 * hit;
}
checkDownmix(encodeWav(centered, RATE, 2), 'centered');

const rng = random(99);
const wide = new Float64Array(RATE * 2);
for (let i = 0; i < wide.length; i += 1) wide[i] = 0.12 * (rng() + rng() + rng() + rng() - 2);
checkDownmix(encodeWav(wide, RATE, 2), 'decorrelated');

const monoWav = encodeWav(wide.subarray(0, RATE), RATE, 1);
assert.equal(downmixWavToMono(monoWav), monoWav, 'mono input passes through');

const square = new Float64Array(RATE * 2);
for (let i = 0; i < RATE; i += 1) square[i * 2] = square[i * 2 + 1] = i % 96 < 48 ? 0.89 : -0.89;
assert.throws(() => downmixWavToMono(encodeWav(square, RATE, 2)), /misses target/);

// The finite stereo target cannot be satisfied by a cancelled or gated-out mono signal.
for (const residual of [0, 1]) {
  const opposed = new Float64Array(RATE * 2);
  for (let i = 0; i < RATE; i += 1) {
    const phase = (2 * Math.PI * (i % 48)) / 48;
    const sample = Math.round(9000 * Math.sin(phase));
    opposed[i * 2] = sample / 32767;
    opposed[i * 2 + 1] = (-sample + residual * Math.sign(sample)) / 32767;
  }
  const wav = encodeWav(opposed, RATE, 2);
  assert.ok(Number.isFinite(measureLufs(decode(wav).pcm, 2, RATE)));
  assert.throws(
    () => downmixWavToMono(wav),
    /downmix: delivered signal has no measurable loudness/,
  );
}

// A source without measurable loudness does not impose a finite target.
const silence = downmixWavToMono(encodeWav(new Float64Array(RATE * 2), RATE, 2));
assert.equal(decode(silence).channels, 1);
assert.equal(peakOf(decode(silence).pcm), 0);

// Below the absolute gate a centered tone still needs the source peak ceiling.
for (const gain of [0.0005, 0.0008]) {
  const base = fixture();
  const source = native({
    ...base,
    channels: 2,
    voices: [{ ...base.voices[0]!, gain: envelope(gain) }],
  });
  const wav = compileSoundSource(source, 'test.ashfox')[0]!.wav;
  const stereo = decode(wav);
  assert.equal(measureLufs(stereo.pcm, 2, RATE), -Infinity);
  const mono = decode(downmixWavToMono(wav));
  assert.equal(mono.channels, 1);
  assert.ok(peakOf(mono.pcm) > 0);
  assert.ok(peakOf(mono.pcm) <= peakOf(stereo.pcm));
}

// A quiet signal on one side stays at the unboosted equal-power mix.
const leftOnly = new Float64Array(RATE * 2);
for (let i = 0; i < RATE; i += 1) leftOnly[i * 2] = (7 * Math.sin((i * Math.PI) / 24)) / 32767;
const leftWav = encodeWav(leftOnly, RATE, 2);
const leftPcm = decode(leftWav).pcm;
assert.equal(measureLufs(leftPcm, 2, RATE), -Infinity);
assert.deepEqual(
  downmixWavToMono(leftWav),
  encodeWav(
    Float64Array.from({ length: RATE }, (_, i) => leftPcm[i * 2]! * Math.SQRT1_2),
    RATE,
    1,
  ),
);

// Short signals are measurable below the absolute gate. An eight-LSB tone
// previously passed the floating-point solve but the encoded PCM missed by 1.1 LU.
const quietWav = (amplitude: number): Uint8Array => {
  const pcm = new Float64Array(480 * 2);
  for (let i = 0; i < 480; i += 1) {
    const phase = (2 * Math.PI * (i % 48)) / 48;
    pcm[i * 2] = Math.round(amplitude * Math.sin(phase)) / 32767;
    pcm[i * 2 + 1] = Math.round(2 * Math.cos(phase)) / 32767;
  }
  return encodeWav(pcm, RATE, 2);
};
assert.throws(() => downmixWavToMono(quietWav(8)), /downmix: delivered loudness .* misses target/);
checkDownmix(quietWav(10), 'just inside PCM16 loudness tolerance');

const truncatedWav = monoWav.subarray(0, monoWav.length - 8);
const truncatedInfo = inspectWav(truncatedWav);
assert.ok(truncatedInfo.declaredDataSize > truncatedInfo.dataSize);
assert.throws(() => decodeCanonicalPcm16Wav(truncatedWav), /Expected 48 kHz/);

process.stdout.write('downmix: loudness-matched mono under the source peak passed\n');

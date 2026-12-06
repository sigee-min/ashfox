import assert from 'node:assert/strict';
import { decodeCanonicalPcm16Wav, downmixWavToMono, encodeWav, inspectWav } from '../../src';
import { measureLufs } from '../../src/loudness';
import { random } from '../../src/random';

// Java pack mono downmix keeps the stereo master's loudness under its peak, for
// both correlated (centered) and decorrelated material, and fails loudly when
// it cannot instead of shipping a quieter file.
const RATE = 48000;
const decode = (wav: Uint8Array): { pcm: Float64Array; channels: 1 | 2 } => {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const channels = view.getUint16(22, true) as 1 | 2;
  const pcm = new Float64Array((wav.length - 44) / 2);
  for (let i = 0; i < pcm.length; i += 1) pcm[i] = view.getInt16(44 + i * 2, true) / 32767;
  return { pcm, channels };
};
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

const truncatedWav = monoWav.subarray(0, monoWav.length - 8);
const truncatedInfo = inspectWav(truncatedWav);
assert.ok(truncatedInfo.declaredDataSize > truncatedInfo.dataSize);
assert.throws(() => decodeCanonicalPcm16Wav(truncatedWav), /Expected 48 kHz/);

process.stdout.write('downmix: loudness-matched mono under the source peak passed\n');

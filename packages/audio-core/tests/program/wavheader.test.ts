import assert from 'node:assert/strict';
import {
  decodeCanonicalPcm16Samples,
  decodeCanonicalPcm16Wav,
  encodeWav,
  readCanonicalPcm16Header,
} from '../../src';

const readers = [readCanonicalPcm16Header, decodeCanonicalPcm16Samples, decodeCanonicalPcm16Wav];

for (const channels of [1, 2] as const) {
  const pcm = new Float64Array([-1, 0, 1234 / 32767, 1]);
  const wav = encodeWav(pcm, 48000, channels);
  const frames = pcm.length / channels;
  for (const byteOffset of [0, 7]) {
    const backing = new Uint8Array(wav.length + byteOffset + 3);
    backing.set(wav, byteOffset);
    const bytes = backing.subarray(byteOffset, byteOffset + wav.length);
    assert.deepEqual(readCanonicalPcm16Header(bytes), { channels, frames });
    assert.deepEqual(decodeCanonicalPcm16Samples(bytes).pcm, pcm);
    assert.deepEqual(encodeWav(decodeCanonicalPcm16Samples(bytes).pcm, 48000, channels), wav);
    const decoded = decodeCanonicalPcm16Wav(bytes);
    for (let ch = 0; ch < channels; ch++) {
      assert.deepEqual(
        decoded.channelData[ch],
        Float32Array.from({ length: frames }, (_, i) => pcm[i * channels + ch]! * (32767 / 32768)),
      );
    }

    // Each malformed raw field must fail before either decoder interprets samples.
    for (const [offset, width, value] of [
      [16, 4, 0],
      [16, 4, 15], // RIFF padding would otherwise keep the data chunk at byte 36.
      [16, 4, 17],
      [22, 2, 0],
      [22, 2, 3],
      [28, 4, 0],
      [28, 4, 1],
      [28, 4, 48000 * channels * 2 + 1],
      [32, 2, 0],
      [32, 2, 1],
      [32, 2, channels * 2 + 1],
    ] as const) {
      const malformed = backing.slice().subarray(byteOffset, byteOffset + wav.length);
      const view = new DataView(malformed.buffer, malformed.byteOffset, malformed.byteLength);
      if (width === 2) view.setUint16(offset, value, true);
      else view.setUint32(offset, value, true);
      for (const read of readers) {
        assert.throws(() => read(malformed), /Expected 48 kHz|Invalid WAV header/);
      }
    }
    for (const read of readers) {
      assert.throws(() => read(bytes.subarray(0, bytes.length - 1)), /Expected 48 kHz/);
    }
  }
}

process.stdout.write('wavheader: canonical raw fields and mono/stereo sample roundtrips passed\n');

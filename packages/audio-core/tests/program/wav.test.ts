import assert from 'node:assert/strict';
import {
  decodeCanonicalPcm16Samples,
  decodeCanonicalPcm16Wav,
  encodeWav,
  inspectWav,
  readCanonicalPcm16Header,
} from '../../src';

const mutateWav = (
  base: Uint8Array,
  mutate: (view: DataView, bytes: Uint8Array) => void,
): Uint8Array => {
  const copy = new Uint8Array(base);
  mutate(new DataView(copy.buffer, copy.byteOffset, copy.byteLength), copy);
  return copy;
};

const withByteOffset = (bytes: Uint8Array, offset = 7): Uint8Array => {
  const padded = new Uint8Array(bytes.length + offset + 5);
  padded.fill(0xa5);
  padded.set(bytes, offset);
  return padded.subarray(offset, offset + bytes.length);
};

const withExtendedFmtChunk = (base: Uint8Array): Uint8Array => {
  const extra = 2;
  const out = new Uint8Array(base.length + extra);
  out.set(base.subarray(0, 36), 0);
  out.set(base.subarray(36), 36 + extra);
  const view = new DataView(out.buffer);
  view.setUint32(4, out.length - 8, true);
  view.setUint32(16, 16 + extra, true);
  return out;
};

const withLeadingJunkChunk = (base: Uint8Array): Uint8Array => {
  const junk = new Uint8Array(12);
  junk.set([0x4a, 0x55, 0x4e, 0x4b, 4, 0, 0, 0, 0, 0, 0, 0]); // JUNK + size 4 + 4 zero bytes
  const out = new Uint8Array(base.length + junk.length);
  out.set(base.subarray(0, 12), 0);
  out.set(junk, 12);
  out.set(base.subarray(12), 12 + junk.length);
  new DataView(out.buffer).setUint32(4, out.length - 8, true);
  return out;
};

const assertRejectedByCanonicalReaders = (
  wav: Uint8Array,
  pattern: RegExp,
  label: string,
): void => {
  for (const candidate of [wav, withByteOffset(wav)]) {
    assert.throws(() => readCanonicalPcm16Header(candidate), pattern, `${label}: header`);
    assert.throws(() => decodeCanonicalPcm16Samples(candidate), pattern, `${label}: samples`);
    assert.throws(() => decodeCanonicalPcm16Wav(candidate), pattern, `${label}: wav`);
  }
};

const measureSampleWork = (
  run: () => void,
): { float32: number; float64: number; reads: number } => {
  let float32 = 0;
  let float64 = 0;
  let reads = 0;
  const OriginalFloat32Array = globalThis.Float32Array;
  const OriginalFloat64Array = globalThis.Float64Array;
  const originalGetInt16 = DataView.prototype.getInt16;
  globalThis.Float32Array = new Proxy(OriginalFloat32Array, {
    construct(target, args, newTarget) {
      float32 += 1;
      return Reflect.construct(target, args, newTarget) as Float32Array;
    },
  });
  globalThis.Float64Array = new Proxy(OriginalFloat64Array, {
    construct(target, args, newTarget) {
      float64 += 1;
      return Reflect.construct(target, args, newTarget) as Float64Array;
    },
  });
  DataView.prototype.getInt16 = function (byteOffset, littleEndian) {
    reads += 1;
    return originalGetInt16.call(this, byteOffset, littleEndian);
  };
  try {
    run();
  } finally {
    globalThis.Float32Array = OriginalFloat32Array;
    globalThis.Float64Array = OriginalFloat64Array;
    DataView.prototype.getInt16 = originalGetInt16;
  }
  return { float32, float64, reads };
};

// Normal mono and stereo encoding bytes remain canonical and unchanged.
const expectedMono = new Uint8Array([
  0x52,
  0x49,
  0x46,
  0x46, // RIFF
  44,
  0,
  0,
  0, // chunk size (52 - 8)
  0x57,
  0x41,
  0x56,
  0x45, // WAVE
  0x66,
  0x6d,
  0x74,
  0x20, // fmt
  16,
  0,
  0,
  0, // fmt chunk size = 16
  1,
  0, // PCM format = 1
  1,
  0, // channels = 1
  0x80,
  0xbb,
  0x00,
  0x00, // sampleRate = 48000
  0x00,
  0x77,
  0x01,
  0x00, // byteRate = 96000
  2,
  0, // blockAlign = 2
  16,
  0, // bitsPerSample = 16
  0x64,
  0x61,
  0x74,
  0x61, // data
  8,
  0,
  0,
  0, // dataSize = 8 (4 frames * 2 bytes)
  0xcd,
  0x0c,
  0xcd,
  0x0c,
  0xcd,
  0x0c,
  0xcd,
  0x0c, // round(0.1 * 32767) = 3277 = 0x0ccd
]);
const expectedStereo = new Uint8Array([
  0x52,
  0x49,
  0x46,
  0x46, // RIFF
  52,
  0,
  0,
  0, // chunk size (60 - 8)
  0x57,
  0x41,
  0x56,
  0x45, // WAVE
  0x66,
  0x6d,
  0x74,
  0x20, // fmt
  16,
  0,
  0,
  0, // fmt chunk size = 16
  1,
  0, // PCM format = 1
  2,
  0, // channels = 2
  0x80,
  0xbb,
  0x00,
  0x00, // sampleRate = 48000
  0x00,
  0xee,
  0x02,
  0x00, // byteRate = 192000
  4,
  0, // blockAlign = 4
  16,
  0, // bitsPerSample = 16
  0x64,
  0x61,
  0x74,
  0x61, // data
  16,
  0,
  0,
  0, // dataSize = 16 (4 frames * 4 bytes)
  0xcd,
  0x0c,
  0xcd,
  0x0c,
  0xcd,
  0x0c,
  0xcd,
  0x0c,
  0xcd,
  0x0c,
  0xcd,
  0x0c,
  0xcd,
  0x0c,
  0xcd,
  0x0c,
]);
assert.equal(
  Buffer.compare(encodeWav(new Float64Array(4).fill(0.1), 48000, 1), expectedMono),
  0,
  'mono encoded WAV bytes must remain unchanged',
);
assert.equal(
  Buffer.compare(encodeWav(new Float64Array(8).fill(0.1), 48000, 2), expectedStereo),
  0,
  'stereo encoded WAV bytes must remain unchanged',
);

for (const channels of [1, 2] as const) {
  const frames = 4;
  const pcm = new Float64Array(frames * channels);
  for (let i = 0; i < pcm.length; i += 1) pcm[i] = ((i % 2 === 0 ? 1 : -1) * (i + 1)) / 10;
  const wav = encodeWav(pcm, 48000, channels);
  const shifted = withByteOffset(wav);

  // Valid controls and nonzero-byteOffset views pass with identical dimensions and samples.
  assert.deepEqual(
    measureSampleWork(() => {
      assert.deepEqual(readCanonicalPcm16Header(wav), { channels, frames });
      assert.deepEqual(readCanonicalPcm16Header(shifted), { channels, frames });
    }),
    { float32: 0, float64: 0, reads: 0 },
    'canonical header validation must not allocate or read PCM samples',
  );
  const directSamples = decodeCanonicalPcm16Samples(wav);
  const shiftedSamples = decodeCanonicalPcm16Samples(shifted);
  assert.equal(directSamples.sample_rate, 48000);
  assert.equal(directSamples.channels, channels);
  assert.equal(directSamples.frames, frames);
  assert.deepEqual(shiftedSamples, directSamples);

  const directWav = decodeCanonicalPcm16Wav(wav);
  const shiftedWav = decodeCanonicalPcm16Wav(shifted);
  assert.equal(directWav.sample_rate, 48000);
  assert.equal(directWav.channels, channels);
  assert.equal(directWav.channelData.length, channels);
  assert.deepEqual(shiftedWav, directWav);

  // Zero-frame canonical WAV remains accepted.
  const empty = encodeWav(new Float64Array(0), 48000, channels);
  assert.deepEqual(readCanonicalPcm16Header(withByteOffset(empty)), { channels, frames: 0 });

  const otherBlockAlign = channels === 1 ? 4 : 2;
  const malformedCases: readonly [string, Uint8Array][] = [
    ['zero channels', mutateWav(wav, (v) => v.setUint16(22, 0, true))],
    ['unsupported 3 channels', mutateWav(wav, (v) => v.setUint16(22, 3, true))],
    [
      'unsupported 3 channels with consistent rate/align',
      mutateWav(wav, (v) => {
        v.setUint16(22, 3, true);
        v.setUint16(32, 6, true);
        v.setUint32(28, 48000 * 6, true);
      }),
    ],
    ['byteRate = 1', mutateWav(wav, (v) => v.setUint32(28, 1, true))],
    ['byteRate = 0', mutateWav(wav, (v) => v.setUint32(28, 0, true))],
    [
      'mismatched channel byteRate',
      mutateWav(wav, (v) => v.setUint32(28, 48000 * otherBlockAlign, true)),
    ],
    ['blockAlign = 1', mutateWav(wav, (v) => v.setUint16(32, 1, true))],
    ['blockAlign = 0', mutateWav(wav, (v) => v.setUint16(32, 0, true))],
    [
      'mismatched channel blockAlign',
      mutateWav(wav, (v) => v.setUint16(32, otherBlockAlign, true)),
    ],
    [
      'inconsistent blockAlign with matching byteRate',
      mutateWav(wav, (v) => {
        v.setUint16(32, 1, true);
        v.setUint32(28, 48000, true);
      }),
    ],
    ['odd fmt chunk size 15', mutateWav(wav, (v) => v.setUint32(16, 15, true))],
    ['short fmt chunk size 14', mutateWav(wav, (v) => v.setUint32(16, 14, true))],
    ['extended fmt chunk size 18', withExtendedFmtChunk(wav)],
    ['leading JUNK chunk before fmt', withLeadingJunkChunk(wav)],
    ['non-PCM format 3', mutateWav(wav, (v) => v.setUint16(20, 3, true))],
    ['non-48kHz sample rate', encodeWav(pcm, 44100, channels)],
    ['non-16-bit depth', mutateWav(wav, (v) => v.setUint16(34, 24, true))],
    ['bad RIFF size', mutateWav(wav, (v) => v.setUint32(4, wav.length - 9, true))],
    ['bad data chunk size', mutateWav(wav, (v) => v.setUint32(40, wav.length - 46, true))],
    ['truncated payload', wav.subarray(0, wav.length - 1)],
  ];

  for (const [label, bad] of malformedCases) {
    assert.deepEqual(
      measureSampleWork(() =>
        assertRejectedByCanonicalReaders(bad, /Expected 48 kHz/, `${channels}ch ${label}`),
      ),
      { float32: 0, float64: 0, reads: 0 },
      `${channels}ch ${label} must fail before PCM allocation`,
    );
  }

  assertRejectedByCanonicalReaders(
    wav.subarray(0, 43),
    /Invalid WAV header/,
    `${channels}ch short`,
  );
  assertRejectedByCanonicalReaders(
    mutateWav(wav, (_v, b) => {
      b[0] = 0;
    }),
    /Invalid WAV header/,
    `${channels}ch bad RIFF`,
  );
  assertRejectedByCanonicalReaders(
    mutateWav(wav, (_v, b) => {
      b[8] = 0;
    }),
    /Invalid WAV header/,
    `${channels}ch bad WAVE`,
  );

  // Permissive inspectWav remains separate from the strict canonical reader.
  const zeroChannel = mutateWav(wav, (v) => v.setUint16(22, 0, true));
  assert.equal(inspectWav(zeroChannel).channels, 1);
  const junked = withLeadingJunkChunk(wav);
  assert.equal(inspectWav(junked).dataOffset, 56);
  const truncated = wav.subarray(0, wav.length - 2);
  assert.ok(inspectWav(truncated).declaredDataSize > inspectWav(truncated).dataSize);
}

process.stdout.write('wav: canonical PCM16 header validation passed\n');

import assert from 'node:assert/strict';
import { soundWaveBins } from '../../src/observe/operations';

const WAV_HEADER_BYTES = 44;

const buildPcm16Wav = (samples: readonly number[], channels: 1 | 2): Uint8Array => {
  const dataBytes = samples.length * 2;
  const wav = new Uint8Array(WAV_HEADER_BYTES + dataBytes);
  const view = new DataView(wav.buffer);
  const writeAscii = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i++) wav[offset + i] = text.charCodeAt(i);
  };
  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, 48000, true);
  view.setUint32(28, 48000 * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < samples.length; i++) {
    view.setInt16(WAV_HEADER_BYTES + i * 2, samples[i] ?? 0, true);
  }
  return wav;
};

const embedWithOffset = (wav: Uint8Array, byteOffset: number): Uint8Array => {
  const backing = new Uint8Array(byteOffset + wav.byteLength + 19);
  backing.fill(0x7f);
  backing.set(wav, byteOffset);
  return new Uint8Array(backing.buffer, byteOffset, wav.byteLength);
};

const verifyMonoAndStereo = (): void => {
  // Mono: 8 frames across 4 bins, including full negative scale (-32768) and silence.
  const monoSamples = [0, 8192, -16384, 4096, 32767, -1024, -32768, 0];
  const monoWav = buildPcm16Wav(monoSamples, 1);
  const expectedMono = [8192 / 32768, 16384 / 32768, 32767 / 32768, 1];
  assert.deepEqual(soundWaveBins({ wav: monoWav, frames: 8, channels: 1 }, 4), expectedMono);

  // Bins > frames leaves empty bins at 0; zero bins returns empty array.
  assert.deepEqual(soundWaveBins({ wav: monoWav, frames: 2, channels: 1 }, 4), [
    0,
    0,
    0,
    8192 / 32768,
  ]);
  assert.deepEqual(soundWaveBins({ wav: monoWav, frames: 8, channels: 1 }, 0), []);

  // Stereo: 6 interleaved frames across 3 bins; L and R alternate dominating peaks.
  const stereoSamples = [
    1024,
    -12288,
    2048,
    4096, // bin 0 -> max is |-12288| (R)
    24576,
    -8192,
    -4096,
    16384, // bin 1 -> max is |24576| (L)
    -32768,
    16384,
    0,
    32767, // bin 2 -> max is |-32768| (L)
  ];
  const stereoWav = buildPcm16Wav(stereoSamples, 2);
  const expectedStereo = [12288 / 32768, 24576 / 32768, 1];
  assert.deepEqual(soundWaveBins({ wav: stereoWav, frames: 6, channels: 2 }, 3), expectedStereo);

  // Nonzero byteOffset slices (both odd unaligned and even offsets) with noisy surrounding bytes.
  for (const offset of [13, 64]) {
    const slicedMono = embedWithOffset(monoWav, offset);
    assert.equal(slicedMono.byteOffset, offset);
    assert.deepEqual(soundWaveBins({ wav: slicedMono, frames: 8, channels: 1 }, 4), expectedMono);

    const slicedStereo = embedWithOffset(stereoWav, offset);
    assert.equal(slicedStereo.byteOffset, offset);
    assert.deepEqual(
      soundWaveBins({ wav: slicedStereo, frames: 6, channels: 2 }, 3),
      expectedStereo,
    );
  }
};

const verifyLargeStereoZeroCopy = (): void => {
  const frames = 2_000_000;
  const channels = 2;
  const bins = 128;
  const wav = new Uint8Array(WAV_HEADER_BYTES + frames * channels * 2);
  const view = new DataView(wav.buffer);

  // Plant known peaks in distinct bins across both channels.
  const planted: ReadonlyArray<{
    readonly bin: number;
    readonly ch: number;
    readonly value: number;
  }> = [
    { bin: 0, ch: 0, value: 16384 },
    { bin: 63, ch: 1, value: -24576 },
    { bin: 127, ch: 1, value: -32768 },
  ];
  for (const entry of planted) {
    const frame = Math.floor((entry.bin * frames) / bins) + 7;
    view.setInt16(WAV_HEADER_BYTES + (frame * channels + entry.ch) * 2, entry.value, true);
  }

  const sliced = embedWithOffset(wav, 17);
  let bufferFromCalls = 0;
  const originalBufferFrom = Buffer.from;
  const trackedBufferFrom = new Proxy(originalBufferFrom, {
    apply(target, thisArg, args) {
      bufferFromCalls += 1;
      return Reflect.apply(target, thisArg, args);
    },
  });

  let largeUint8Allocs = 0;
  const OriginalUint8Array = globalThis.Uint8Array;
  const TrackedUint8Array = new Proxy(OriginalUint8Array, {
    construct(target, args, newTarget) {
      const instance = Reflect.construct(target, args, newTarget) as Uint8Array;
      if (instance.byteLength >= 4096) largeUint8Allocs += 1;
      return instance;
    },
  });

  const beforeArrayBuffers = process.memoryUsage().arrayBuffers;
  let result: number[] = [];
  Buffer.from = trackedBufferFrom;
  globalThis.Uint8Array = TrackedUint8Array;
  try {
    result = soundWaveBins({ wav: sliced, frames, channels }, bins);
  } finally {
    Buffer.from = originalBufferFrom;
    globalThis.Uint8Array = OriginalUint8Array;
  }
  const arrayBufferGrowth = process.memoryUsage().arrayBuffers - beforeArrayBuffers;

  assert.equal(result.length, bins);
  assert.equal(result[0], 16384 / 32768);
  assert.equal(result[63], 24576 / 32768);
  assert.equal(result[127], 1);
  assert.equal(result[1], 0);
  assert.equal(bufferFromCalls, 0, 'soundWaveBins must not copy WAV via Buffer.from');
  assert.equal(largeUint8Allocs, 0, 'soundWaveBins must not allocate large Uint8Array copies');
  assert.ok(
    arrayBufferGrowth < 64 * 1024,
    `expected bounded arrayBuffer growth (< 64 KiB), got ${arrayBufferGrowth} bytes`,
  );
};

const verifyTruncatedInput = (): void => {
  const truncated = new Uint8Array(WAV_HEADER_BYTES + 2);
  assert.throws(() => soundWaveBins({ wav: truncated, frames: 4, channels: 2 }, 2), RangeError);
};

verifyMonoAndStereo();
verifyLargeStereoZeroCopy();
verifyTruncatedInput();
console.log('CLI soundwave tests passed.');

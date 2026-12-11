import assert from 'node:assert/strict';
import path from 'node:path';
import { encodeWav, measure, readCanonicalPcm16Header } from '@ashfox/audio-core';
import { measureVerifiedPcm, verifyPcm } from '../../../../packages/asset-build/src/bundle/audio';
import { verifyCatalogAsset } from '../../../../packages/asset-build/src/node/verifyAssets';
import { readGameAssetManifest } from '../../../../packages/asset-build/src/packs/game/read';
import { digest } from '../../../../packages/asset-build/src/shared/digest';

const directory = process.cwd();
const makeVariant = (id: string, frames: number, channels: 1 | 2) => {
  const pcm = new Float64Array(frames * channels);
  pcm[0] = 1;
  pcm[1] = 1234 / 32767;
  pcm[pcm.length - 1] = -1;
  const wav = Buffer.from(encodeWav(pcm, 48000, channels));
  return {
    wav,
    file: { path: `assets/tone/${id}.wav`, sha256: digest(wav), byteLength: wav.length },
    variant: {
      id,
      frames,
      channels,
      sampleRate: 48000,
      playback: { kind: 'oneshot' },
      ...measure(pcm, channels),
    },
  };
};

const stereo = makeVariant('stereo', 1_000_000, 2);
const mono = makeVariant('mono', 16, 1);
const files = [stereo.file, mono.file];
const variants = [stereo.variant, mono.variant];
const fileByPath = new Map(files.map((file) => [file.path, file]));
const cache = new Map(
  [stereo, mono].map(({ file, wav }) => [path.resolve(directory, file.path), wav]),
);
const verify = (metadata = variants) =>
  verifyCatalogAsset(
    directory,
    { id: 'tone', kind: 'sound', directory: 'source', files, metadata: { variants: metadata } },
    fileByPath,
    new Set(),
    [],
    cache,
  );

const sampleWork = (run: () => void) => {
  const float32: number[] = [];
  const float64: number[] = [];
  let reads = 0;
  const OriginalFloat32Array = globalThis.Float32Array;
  const OriginalFloat64Array = globalThis.Float64Array;
  const originalRead = DataView.prototype.getInt16;
  const track = <T extends Float32ArrayConstructor | Float64ArrayConstructor>(
    original: T,
    allocations: number[],
  ): T =>
    new Proxy(original, {
      construct(target, args, newTarget) {
        const samples = Reflect.construct(target, args, newTarget) as Float32Array | Float64Array;
        allocations.push(samples.length);
        return samples;
      },
    });
  globalThis.Float32Array = track(OriginalFloat32Array, float32);
  globalThis.Float64Array = track(OriginalFloat64Array, float64);
  DataView.prototype.getInt16 = function (byteOffset, littleEndian) {
    reads++;
    return originalRead.call(this, byteOffset, littleEndian);
  };
  try {
    run();
  } finally {
    globalThis.Float32Array = OriginalFloat32Array;
    globalThis.Float64Array = OriginalFloat64Array;
    DataView.prototype.getInt16 = originalRead;
  }
  return { float32, float64, reads };
};

const noSampleWork = { float32: [], float64: [], reads: 0 };
const expectedSamples = [
  stereo.variant.frames * stereo.variant.channels,
  mono.variant.frames * mono.variant.channels,
];
assert.deepEqual(
  sampleWork(() => verify()),
  { float32: [], float64: expectedSamples, reads: expectedSamples[0]! + expectedSamples[1]! },
  'measured source verification must decode one sample buffer per WAV',
);

assert.deepEqual(
  sampleWork(() => {
    verifyPcm(stereo.wav, stereo.variant.frames, 2);
    verifyPcm(mono.wav, mono.variant.frames);
  }),
  noSampleWork,
  'pack WAV verification must not allocate or decode samples',
);

const rejectBeforeDecode = (run: () => void, channels: 1 | 2): void => {
  assert.deepEqual(
    sampleWork(() =>
      assert.throws(run, {
        code: 'output.integrity',
        exitCode: 3,
        message: `Sound metadata does not match ${channels === 2 ? 'stereo' : 'mono'} 48 kHz PCM16 WAV`,
      }),
    ),
    noSampleWork,
  );
};
rejectBeforeDecode(() => verify([{ ...stereo.variant, channels: 1 }, mono.variant]), 1);
rejectBeforeDecode(
  () => verify([{ ...stereo.variant, frames: stereo.variant.frames + 1 }, mono.variant]),
  2,
);
rejectBeforeDecode(() => verifyPcm(stereo.wav, stereo.variant.frames * 2, 1), 1);
rejectBeforeDecode(() => verifyPcm(stereo.wav, stereo.variant.frames - 1, 2), 2);

for (const channels of [1, 2] as const) {
  // A single frame at a nonzero byte offset is sufficient; no sample read is needed.
  const oneFrame = encodeWav(new Float64Array(channels), 48000, channels);
  const padded = new Uint8Array(oneFrame.length + 5);
  padded.set(oneFrame, 3);
  const wav = padded.subarray(3, 3 + oneFrame.length);
  assert.deepEqual(
    sampleWork(() => verifyPcm(wav, 1, channels)),
    noSampleWork,
  );

  const malformed = [
    wav.subarray(0, wav.length - 1), // truncated payload
    encodeWav(new Float64Array(channels), 44100, channels), // wrong sample rate
  ];
  // Even if the declared sizes match the byte length, a partial frame is not PCM.
  const partial = Buffer.from(wav.subarray(0, wav.length - channels));
  partial.writeUInt32LE(partial.length - 8, 4);
  partial.writeUInt32LE(partial.length - 44, 40);
  assert.throws(() => readCanonicalPcm16Header(partial), /Expected 48 kHz/);
  malformed.push(partial);
  for (const bytes of malformed) {
    rejectBeforeDecode(() => verifyPcm(bytes, 1, channels), channels);
    rejectBeforeDecode(() => measureVerifiedPcm(bytes, 1, channels), channels);
  }

  // Inconsistent canonical PCM16 header fields must fail with output.integrity before decode.
  const fourFrames = encodeWav(new Float64Array(channels * 4).fill(0.1), 48000, channels);
  assert.deepEqual(
    sampleWork(() => verifyPcm(fourFrames, 4, channels)),
    noSampleWork,
  );
  const mutateFourFrames = (edit: (view: DataView) => void): Uint8Array => {
    const copy = new Uint8Array(fourFrames);
    edit(new DataView(copy.buffer, copy.byteOffset, copy.byteLength));
    return copy;
  };
  const extendedFmt = new Uint8Array(fourFrames.length + 2);
  extendedFmt.set(fourFrames.subarray(0, 36), 0);
  extendedFmt.set(fourFrames.subarray(36), 38);
  new DataView(extendedFmt.buffer).setUint32(4, extendedFmt.length - 8, true);
  new DataView(extendedFmt.buffer).setUint32(16, 18, true);

  for (const bad of [
    mutateFourFrames((v) => v.setUint16(22, 0, true)), // zero numChannels
    mutateFourFrames((v) => v.setUint16(22, 3, true)), // unsupported numChannels
    mutateFourFrames((v) => v.setUint32(28, 1, true)), // inconsistent byteRate
    mutateFourFrames((v) => v.setUint16(32, 1, true)), // inconsistent blockAlign
    mutateFourFrames((v) => v.setUint32(16, 15, true)), // odd noncanonical fmt chunk size
    extendedFmt, // 18-byte noncanonical fmt chunk size
  ]) {
    rejectBeforeDecode(() => verifyPcm(bad, 4, channels), channels);
    rejectBeforeDecode(() => measureVerifiedPcm(bad, 4, channels), channels);
  }
}

assert.throws(
  () => verify([stereo.variant, { ...mono.variant, peak: 0 }]),
  /Audio statistics do not match PCM/,
);
const badHeader = Buffer.from(mono.wav);
badHeader[0] = 0;
rejectBeforeDecode(() => verifyPcm(badHeader, mono.variant.frames, 1), 1);
rejectBeforeDecode(() => measureVerifiedPcm(badHeader, mono.variant.frames, 1), 1);
cache.set(path.resolve(directory, mono.file.path), badHeader);
assert.throws(() => verify(), /Sound metadata/);

const playbackReaders = (frames: number, channels: 1 | 2) => {
  const { file, variant, wav } = makeVariant('boundary', frames, channels);
  return {
    bundle: (playback: unknown) =>
      verifyCatalogAsset(
        directory,
        {
          id: 'tone',
          kind: 'sound',
          directory: 'source',
          files: [file],
          metadata: { variants: [{ ...variant, playback }] },
        },
        new Map([[file.path, file]]),
        new Set(),
        [],
        new Map([[path.resolve(directory, file.path), wav]]),
      ),
    game: (playback: unknown, stream: boolean) =>
      readGameAssetManifest({
        format: 'ashfox-game-assets',
        version: 1,
        assets: [
          {
            id: 'tone',
            kind: 'sound',
            codec: 'wav',
            files: [file],
            variants: [
              {
                id: variant.id,
                file: file.path,
                durationSeconds: frames / 48000,
                sampleRate: 48000,
                channels,
                frames,
                playback,
                stream,
              },
            ],
          },
        ],
      }),
  };
};

const invalidPlayback = {
  code: 'output.integrity',
  exitCode: 3,
  message: 'Invalid sound playback metadata',
};
const invalidGamePlayback = {
  ...invalidPlayback,
  message: /^Game manifest: assets\[0\]\.variants\[0\]\.playback\b/,
};
for (const channels of [1, 2] as const) {
  for (const frames of [2399, 2400, 2401]) {
    const readers = playbackReaders(frames, channels);
    const loop = { kind: 'loop', startFrame: 0, endFrame: frames };
    if (frames === 2399) {
      // A correctly sized WAV does not make an undersized loop valid.
      assert.throws(() => readers.bundle(loop), invalidPlayback);
      assert.throws(() => readers.game(loop, true), {
        ...invalidGamePlayback,
        message:
          'Game manifest: assets[0].variants[0].playback loop requires at least 2400 delivered frames',
      });
    } else {
      readers.bundle(loop);
      readers.game(loop, true);
    }
    readers.bundle({ kind: 'oneshot' });
    readers.game({ kind: 'oneshot' }, false);
    for (const malformed of [
      null,
      { kind: 'loop', startFrame: 1, endFrame: frames },
      { kind: 'loop', startFrame: 0, endFrame: channels === 2 ? frames * channels : frames + 1 },
      { kind: 'loop', startFrame: 0 },
      { ...loop, crossfade: 96 },
      { kind: 'oneshot', startFrame: 0 },
    ]) {
      assert.throws(() => readers.bundle(malformed), invalidPlayback);
      assert.throws(() => readers.game(malformed, true), invalidGamePlayback);
    }
  }
}

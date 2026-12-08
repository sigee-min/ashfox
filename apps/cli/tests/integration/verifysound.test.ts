import assert from 'node:assert/strict';
import path from 'node:path';
import { encodeWav, measure } from '@ashfox/audio-core';
import { verifyCatalogAsset } from '../../../../packages/asset-build/src/node/verifyAssets';
import { digest } from '../../../../packages/asset-build/src/shared/digest';

const directory = process.cwd();
const makeVariant = (id: string, frames: number, channels: 1 | 2) => {
  const pcm = new Float64Array(frames * channels);
  pcm[0] = 1;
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

const allocations: number[] = [];
const OriginalFloat64Array = globalThis.Float64Array;
globalThis.Float64Array = new Proxy(OriginalFloat64Array, {
  construct(target, args, newTarget) {
    const samples = Reflect.construct(target, args, newTarget) as Float64Array;
    allocations.push(samples.length);
    return samples;
  },
});
try {
  verify();
} finally {
  globalThis.Float64Array = OriginalFloat64Array;
}
assert.deepEqual(
  allocations,
  [stereo.variant.frames * stereo.variant.channels, mono.variant.frames * mono.variant.channels],
  'verification must allocate one sample buffer per WAV',
);

assert.throws(() => verify([{ ...stereo.variant, channels: 1 }, mono.variant]), /Sound metadata/);
assert.throws(
  () => verify([{ ...stereo.variant, frames: stereo.variant.frames + 1 }, mono.variant]),
  /Sound metadata/,
);
assert.throws(
  () => verify([stereo.variant, { ...mono.variant, peak: 0 }]),
  /Audio statistics do not match PCM/,
);
const badHeader = Buffer.from(mono.wav);
badHeader[0] = 0;
cache.set(path.resolve(directory, mono.file.path), badHeader);
assert.throws(() => verify(), /Sound metadata/);

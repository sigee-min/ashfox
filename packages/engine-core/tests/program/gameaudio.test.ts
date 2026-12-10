import assert from 'node:assert/strict';
import type { GameAssetPack } from '../../src/project/directory/pack';
import type { Artifact, CatalogAsset, PackEncoder } from '../../../asset-build/src/bundle/contract';
import { compileGamePack } from '../../../asset-build/src/packs/game/compile';
import { GAME_WIRE_LIMITS } from '../../src/sdk/gameManifest';
import { readGameAssetManifest } from '../../../asset-build/src/packs/game/read';

const STREAM_MIN_SECONDS = GAME_WIRE_LIMITS.soundStreamMinSeconds;
import { verifyOggStream } from '../../../asset-build/src/node/verifyAssets';

// Game-pack audio delivery: short one-shots preload, loops and long tracks
// stream, and streamed variants inside a wav pack are transcoded to OGG.

const RATE = 48000;
const OGG_MAGIC = [0x4f, 0x67, 0x67, 0x53];

const wav = (frames: number): Uint8Array => {
  const bytes = new Uint8Array(44 + frames * 2);
  const view = new DataView(bytes.buffer);
  [...'RIFF'].forEach((c, i) => (bytes[i] = c.charCodeAt(0)));
  view.setUint32(4, 36 + frames * 2, true);
  [...'WAVEfmt '].forEach((c, i) => (bytes[8 + i] = c.charCodeAt(0)));
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, RATE, true);
  view.setUint32(28, RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  [...'data'].forEach((c, i) => (bytes[36 + i] = c.charCodeAt(0)));
  view.setUint32(40, frames * 2, true);
  return bytes;
};

const stats = { peak: 0, rms: 0, dc: 0, seamDelta: 0, maxAdjacentDelta: 0 };
const VARIANTS = [
  { id: 'hit', frames: RATE / 2, playback: { kind: 'oneshot' as const } },
  { id: 'swell', frames: STREAM_MIN_SECONDS * RATE, playback: { kind: 'oneshot' as const } },
  { id: 'tail', frames: STREAM_MIN_SECONDS * RATE - 1, playback: { kind: 'oneshot' as const } },
  {
    id: 'fire',
    frames: 2 * RATE,
    playback: { kind: 'loop' as const, startFrame: 0 as const, endFrame: 2 * RATE },
  },
];

const asset: CatalogAsset = {
  id: 'sfx_mix',
  kind: 'sound',
  directory: 'assets/sfx_mix',
  metadata: {
    variants: VARIANTS.map((v) => ({ ...v, sampleRate: RATE, channels: 1 as const, ...stats })),
  },
  files: VARIANTS.map((v) => ({
    path: `assets/sfx_mix/${v.id}.wav`,
    sha256: '0'.repeat(64),
    byteLength: 44 + v.frames * 2,
  })),
};
const artifacts: Artifact[] = VARIANTS.map((v) => ({
  path: `assets/sfx_mix/${v.id}.wav`,
  bytes: wav(v.frames),
}));

const pack = (audio: 'wav' | 'ogg'): GameAssetPack => ({
  name: 'game',
  format: 'game_assets',
  directory: 'dist/game',
  archive: false,
  audio,
  unitsPerMeter: 16,
  pixelsPerUnit: 16,
  spriteFilter: 'nearest',
  assets: [{ id: 'sfx.mix', source: 'sfx_mix', path: 'sounds/mix' }],
});

const stubEncoder = (calls: unknown[]): PackEncoder => ({
  fingerprint: 'stub-vorbis',
  encode: async (input, loop) => {
    calls.push(loop ?? null);
    return new Uint8Array([...OGG_MAGIC, input.length & 255, 1, 2, 3]);
  },
});

interface VariantOut {
  id: string;
  file: string;
  stream: boolean;
  codec?: string;
}
const build = async (audio: 'wav' | 'ogg', encoder?: PackEncoder) => {
  const files = await compileGamePack(pack(audio), [asset], artifacts, encoder);
  const json = files.find((f) => f.path === 'game-assets/assets.json')!.bytes;
  const manifest = JSON.parse(new TextDecoder().decode(json));
  const byPath = new Map(files.map((f) => [f.path, f.bytes]));
  const variants = manifest.assets[0].variants as VariantOut[];
  return {
    manifest,
    json,
    variants,
    bytesOf: (v: VariantOut) => byPath.get(`game-assets/${v.file}`)!,
  };
};

const runGameAudioChecks = async (): Promise<void> => {
  // 1. wav pack + encoder: one-shots preload as wav, streamed variants transcode to OGG.
  const calls: unknown[] = [];
  const mixed = await build('wav', stubEncoder(calls));
  const split = Object.fromEntries(mixed.variants.map((v) => [v.id, v]));
  assert.deepEqual(
    mixed.variants.map((v) => [v.id, v.stream, v.codec ?? null, v.file.split('.').pop()]),
    [
      ['hit', false, null, 'wav'],
      ['swell', true, 'ogg', 'ogg'],
      ['tail', false, null, 'wav'],
      ['fire', true, 'ogg', 'ogg'],
    ],
  );
  assert.equal(mixed.manifest.assets[0].codec, 'wav');
  assert.deepEqual(calls, [null, { startSample: 0, lengthSamples: 2 * RATE }]);
  verifyOggStream(mixed.bytesOf(split.swell!));
  verifyOggStream(mixed.bytesOf(split.fire!));
  assert.throws(() => verifyOggStream(mixed.bytesOf(split.hit!)), /OggS/);
  const again = await build('wav', stubEncoder([]));
  assert.deepEqual(again.json, mixed.json, 'byte-stable output');

  // 2. wav pack without an encoder keeps every variant as wav; flags still split.
  const plain = await build('wav');
  assert.deepEqual(
    plain.variants.map((v) => [v.stream, 'codec' in v, v.file.endsWith('.wav')]),
    [
      [false, false, true],
      [true, false, true],
      [false, false, true],
      [true, false, true],
    ],
  );

  // 3. ogg pack: pack codec applies to all variants, so no per-variant override.
  const ogg = await build('ogg', stubEncoder([]));
  assert.ok(ogg.variants.every((v) => !('codec' in v) && v.file.endsWith('.ogg')));
  assert.deepEqual(
    ogg.variants.map((v) => v.stream),
    [false, true, false, true],
  );

  // 4. The closed reader rejects inconsistent delivery metadata.
  const mutate = (
    source: { manifest: unknown },
    edit: (variants: Record<string, unknown>[]) => void,
  ) => {
    const copy = structuredClone(source.manifest) as {
      assets: { variants: Record<string, unknown>[] }[];
    };
    edit(copy.assets[0]!.variants);
    return () => readGameAssetManifest(copy);
  };
  assert.throws(
    mutate(mixed, (v) => (v[0]!.stream = true)),
    /stream/,
  );
  assert.throws(
    mutate(mixed, (v) => delete v[0]!.stream),
    /missing required field 'stream'/,
  );
  assert.throws(
    mutate(mixed, (v) => (v[0]!.extra = 1)),
    /unknown field 'extra'/,
  );
  assert.throws(
    mutate(mixed, (v) => (v[0]!.codec = 'ogg')),
    /codec override/,
  );
  assert.throws(
    mutate(mixed, (v) => (v[1]!.codec = 'wav')),
    /codec is not a valid const/,
  );
  assert.throws(
    mutate(ogg, (v) => (v[1]!.codec = 'ogg')),
    /codec override/,
  );
  assert.throws(
    mutate(mixed, (v) => delete v[1]!.codec),
    /WAV frame count|typed file/,
  );
};

const pending = runGameAudioChecks();
(
  globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(pending);

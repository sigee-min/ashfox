import assert from 'node:assert/strict';
import {
  compileGamePack,
  createVorbisEncoder,
  readGameAssetManifest,
  readVorbisComments,
} from '@ashfox/asset-build';
import { encodeWav, measure } from '@ashfox/audio-core';
import type { GameAssetPack } from '@ashfox/engine-core';
import type {
  Artifact,
  CatalogAsset,
  PackEncoder,
} from '../../../../packages/asset-build/src/bundle/contract';
import {
  readCatalogCrowdMeta,
  type SoundVariantMeta,
} from '../../../../packages/asset-build/src/packs/runtimeProjector';
import { digest } from '../../../../packages/asset-build/src/shared/digest';

const gameAudioFixture = () => {
  const artifacts: Artifact[] = [];
  const assets = ['first', 'second'].map((id, index) => {
    const channels = index === 0 ? 1 : 2;
    const variants = [
      { id: 'z_loop', frames: 4800, playback: { kind: 'loop', startFrame: 0, endFrame: 4800 } },
      { id: 'a_short', frames: 287999, playback: { kind: 'oneshot' } },
      { id: 'm_long', frames: 288000, playback: { kind: 'oneshot' } },
    ] as const;
    const prepared = variants.map((variant) => {
      const pcm = new Float64Array(variant.frames * channels).fill((index + 1) / 32);
      const bytes = encodeWav(pcm, 48000, channels);
      const path = `assets/${id}/${variant.id}.wav`;
      artifacts.push({ path, bytes });
      return {
        file: { path, sha256: digest(bytes), byteLength: bytes.length },
        meta: {
          ...variant,
          sampleRate: 48000,
          channels,
          ...measure(pcm, channels),
        } satisfies SoundVariantMeta,
      };
    });
    return {
      id,
      kind: 'sound',
      directory: id,
      files: prepared.map((p) => p.file),
      metadata: { variants: prepared.map((p) => p.meta) },
    } satisfies CatalogAsset;
  });
  const pack: GameAssetPack = {
    name: 'mixed',
    format: 'game_assets',
    directory: 'pack',
    archive: true,
    audio: 'wav',
    unitsPerMeter: 1,
    pixelsPerUnit: 16,
    spriteFilter: 'nearest',
    assets: ['second', 'first', 'first'].map((source, index) => ({
      source,
      id: `sound.${2 - index}`,
      path: `audio/${2 - index}`,
    })),
  };
  return { pack, assets, artifacts };
};

const main = async () => {
  const { pack, assets, artifacts } = gameAudioFixture();
  const real = await createVorbisEncoder();
  let active = 0,
    peak = 0,
    calls = 0;
  const encoder: PackEncoder = {
    fingerprint: real.fingerprint,
    encode: async (wav, loop) => {
      calls++;
      peak = Math.max(peak, ++active);
      try {
        return await real.encode(wav, loop);
      } finally {
        active--;
      }
    },
  };
  const compiled = await compileGamePack(pack, assets, artifacts, encoder);
  assert.equal(peak, 2);
  assert.equal(active, 0);
  assert.equal(calls, 4);
  const files = new Map(compiled.map(({ path, bytes }) => [path, bytes]));
  const manifest = readGameAssetManifest(
    JSON.parse(Buffer.from(files.get('game-assets/manifest.json')!).toString()),
  );
  assert.deepEqual(
    manifest.assets.map((a) => a.id),
    ['sound.0', 'sound.1', 'sound.2'],
  );
  for (const asset of manifest.assets) {
    assert.equal(asset.kind, 'sound');
    const loopVar = asset.variants.find((v) => v.id === 'z_loop')!;
    const tags = readVorbisComments(files.get(`game-assets/${loopVar.file}`)!);
    assert.equal(tags.LOOPSTART, '0');
    assert.equal(tags.LOOPLENGTH, '4800');
  }
  const repeated = await compileGamePack(
    { ...pack, assets: [...pack.assets].reverse() },
    assets,
    artifacts,
    encoder,
  );
  assert.deepEqual(
    repeated.map((a) => [a.path, digest(a.bytes)]),
    compiled.map((a) => [a.path, digest(a.bytes)]),
  );

  // Codec modes + fail-closed budgets, missing source, and collision preflight.
  const single = { ...pack, archive: false, assets: [pack.assets[0]!] };
  await assert.rejects(compileGamePack({ ...single, audio: 'ogg' }, assets, artifacts), {
    code: 'pack.encoder',
  });
  const failEnc: PackEncoder = {
    fingerprint: 'fail',
    encode: async () => {
      throw new Error('must not run');
    },
  };
  const tooMany = {
    ...pack,
    audio: 'ogg' as const,
    assets: Array.from({ length: 2728 }, (_, i) => ({
      id: `sound.${i}`,
      source: 'first',
      path: `audio/${i}`,
    })),
  };
  await assert.rejects(compileGamePack(tooMany, assets, artifacts, failEnc), {
    code: 'output.budget',
  });
  await assert.rejects(
    compileGamePack(
      {
        ...pack,
        assets: [...pack.assets, { id: 'z.missing', source: 'missing', path: 'missing' }],
      },
      assets,
      artifacts,
      failEnc,
    ),
    { code: 'pack.source' },
  );
  await assert.rejects(
    compileGamePack(
      {
        ...pack,
        assets: [...pack.assets, { id: 'z.collision', source: 'first', path: 'audio/0' }],
      },
      assets,
      artifacts,
      failEnc,
    ),
    { code: 'pack.collision' },
  );
  // BAT pair preflight: absent/valid vs malformed/partial emit nothing on failure.
  const batMeta = JSON.stringify({
    schemaVersion: 2,
    boneCount: 1,
    texelsPerBone: 3,
    width: 3,
    height: 1,
    fps: 15,
    format: 'rgba16f',
    clips: { idle: { id: 0, startRow: 0, frameCount: 1, durationSeconds: 1, loop: 'loop' } },
  });
  const runBat = (
    files: { batBinPath?: string; batJsonPath?: string },
    raw?: Record<string, Uint8Array>,
  ) => {
    const emitted: string[] = [];
    const out = readCatalogCrowdMeta(
      'h',
      { ...files, wavPaths: new Map() },
      (p) => raw?.[p],
      (_p, t) => (emitted.push(t), t),
    );
    return { out, emitted };
  };
  assert.deepEqual(runBat({}), { out: undefined, emitted: [] });
  assert.deepEqual(
    runBat(
      { batBinPath: 'b', batJsonPath: 'j' },
      { b: new Uint8Array(24), j: Buffer.from(batMeta) },
    ).emitted,
    ['h.bat.bin', 'h.bat.json'],
  );
  for (const [f, r] of [
    [{ batBinPath: 'b' }, { b: new Uint8Array(24) }],
    [{ batJsonPath: 'j' }, { j: Buffer.from(batMeta) }],
    [
      { batBinPath: 'b', batJsonPath: 'j' },
      { b: new Uint8Array(24), j: Buffer.from('{bad') },
    ],
    [
      { batBinPath: 'b', batJsonPath: 'j' },
      {
        b: new Uint8Array(24),
        j: Buffer.from(batMeta.replace('"schemaVersion":2', '"schemaVersion":1')),
      },
    ],
    [
      { batBinPath: 'b', batJsonPath: 'j' },
      { b: new Uint8Array(8), j: Buffer.from(batMeta) },
    ],
    [{ batBinPath: 'b', batJsonPath: 'j' }, { j: Buffer.from(batMeta) }],
  ] as const) {
    const emitted: string[] = [];
    assert.throws(
      () =>
        readCatalogCrowdMeta(
          'h',
          { ...f, wavPaths: new Map() },
          (p) => r[p as keyof typeof r],
          (_p, t) => (emitted.push(t), t),
        ),
      { code: 'pack.source' },
    );
    assert.deepEqual(emitted, []);
  }
  console.log('game audio: shared encode bound, preflight, and byte parity ok');
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

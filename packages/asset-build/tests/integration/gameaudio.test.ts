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
import type { SoundVariantMeta } from '../../../../packages/asset-build/src/packs/runtimeProjector';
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

const checkBoundedGameAudio = async () => {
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
  assert.equal(peak, 2, 'one shared two-slot queue across all bindings and variants');
  assert.equal(active, 0);
  assert.equal(calls, 4, 'the repeated source must reuse its two encodes');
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
    assert.equal(asset.codec, 'wav');
    assert.deepEqual(
      asset.variants.map((v) => v.id),
      ['z_loop', 'a_short', 'm_long'],
    );
    const source = pack.assets.find((b) => b.id === asset.id)!.source;
    for (const variant of asset.variants) {
      const wav = artifacts.find((a) => a.path === `assets/${source}/${variant.id}.wav`)!.bytes;
      const bytes = files.get(`game-assets/${variant.file}`)!;
      const stream = variant.id !== 'a_short';
      assert.equal(variant.stream, stream);
      assert.equal(variant.codec, stream ? 'ogg' : undefined);
      const loop = variant.id === 'z_loop' ? { startSample: 0, lengthSamples: 4800 } : undefined;
      assert.deepEqual(
        variant.playback,
        loop ? { kind: 'loop', startFrame: 0, endFrame: 4800 } : { kind: 'oneshot' },
      );
      const expected = stream ? await real.encode(wav, loop) : wav;
      assert.equal(digest(bytes), digest(expected));
      if (loop) {
        const tags = readVorbisComments(bytes);
        assert.equal(tags.LOOPSTART, '0');
        assert.equal(tags.LOOPLENGTH, '4800');
      }
    }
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
  assert.equal(calls, 8, 'the queue/cache must be scoped to each build');
};

const checkGameAudioCodecModes = async () => {
  const { pack, assets, artifacts } = gameAudioFixture();
  const binding = pack.assets[0]!;
  const single = { ...pack, archive: false, assets: [binding] };
  const wavOnly = await compileGamePack(single, assets, artifacts);
  const files = new Map(wavOnly.map(({ path, bytes }) => [path, bytes]));
  const manifest = readGameAssetManifest(
    JSON.parse(Buffer.from(files.get('game-assets/manifest.json')!).toString()),
  );
  const asset = manifest.assets[0]!;
  assert.equal(asset.kind, 'sound');
  assert.equal(asset.codec, 'wav');
  for (const variant of asset.variants) {
    assert.equal(variant.codec, undefined);
    assert.equal(variant.stream, variant.id !== 'a_short');
    const wav = artifacts.find((a) => a.path === `assets/${binding.source}/${variant.id}.wav`)!;
    assert.equal(digest(files.get(`game-assets/${variant.file}`)!), digest(wav.bytes));
  }
  const oggOnly = { ...single, audio: 'ogg' as const };
  await assert.rejects(compileGamePack(oggOnly, assets, artifacts), { code: 'pack.encoder' });
  const real = await createVorbisEncoder();
  const oggFiles = await compileGamePack(oggOnly, assets, artifacts, real);
  const oggManifest = readGameAssetManifest(
    JSON.parse(
      Buffer.from(
        oggFiles.find(({ path }) => path === 'game-assets/manifest.json')!.bytes,
      ).toString(),
    ),
  );
  const oggAsset = oggManifest.assets[0]!;
  assert.equal(oggAsset.kind, 'sound');
  assert.equal(oggAsset.codec, 'ogg');
  for (const variant of oggAsset.variants) {
    assert.equal(variant.codec, undefined);
    assert.equal(variant.stream, variant.id !== 'a_short');
    const wav = artifacts.find((a) => a.path === `assets/${binding.source}/${variant.id}.wav`)!;
    const ogg = oggFiles.find(({ path }) => path === `game-assets/${variant.file}`)!;
    const loop = variant.id === 'z_loop' ? { startSample: 0, lengthSamples: 4800 } : undefined;
    assert.equal(digest(ogg.bytes), digest(await real.encode(wav.bytes, loop)));
  }
};

const checkGameAudioFailure = async () => {
  const { pack, assets, artifacts } = gameAudioFixture();
  const failure = new Error('encode failed');
  let calls = 0,
    settled = false,
    release = () => {};
  const peer = new Promise<void>((resolve) => {
    release = resolve;
  });
  const encoder: PackEncoder = {
    fingerprint: 'failure',
    encode: async (wav) => {
      if (++calls === 1) throw failure;
      await peer;
      return wav;
    },
  };
  const rejected = assert
    .rejects(compileGamePack(pack, assets, artifacts, encoder), (error) => error === failure)
    .then(() => {
      settled = true;
    });
  await new Promise<void>((resolve) => setImmediate(resolve));
  try {
    assert.equal(calls, 2, 'pending work must not start after failure');
    assert.equal(settled, false, 'wait for the active peer to drain');
  } finally {
    release();
    await rejected;
  }
  assert.equal(calls, 2);
  const tooMany = {
    ...pack,
    audio: 'ogg' as const,
    // 2728 bindings * 3 variants + 6 existing artifacts + manifest, ZIP, catalog and receipt.
    assets: Array.from({ length: 2728 }, (_, i) => ({
      id: `sound.${i}`,
      source: 'first',
      path: `audio/${i}`,
    })),
  };
  await assert.rejects(compileGamePack(tooMany, assets, artifacts, encoder), {
    code: 'output.budget',
  });
  const tooLarge = { ...pack, assets: tooMany.assets.slice(0, 500) };
  await assert.rejects(compileGamePack(tooLarge, assets, artifacts, encoder), {
    code: 'output.budget',
  });
  assert.equal(calls, 2, 'reject impossible archive budgets before any encode');
  const missing = {
    ...pack,
    assets: [...pack.assets, { id: 'z.missing', source: 'missing', path: 'missing' }],
  };
  await assert.rejects(compileGamePack(missing, assets, artifacts, encoder), {
    code: 'pack.source',
  });
  assert.equal(calls, 2, 'validate the complete binding plan before encoding');
  const colliding = {
    ...pack,
    assets: [...pack.assets, { id: 'z.collision', source: 'first', path: 'audio/0' }],
  };
  await assert.rejects(compileGamePack(colliding, assets, artifacts, encoder), {
    code: 'pack.collision',
  });
  assert.equal(calls, 2, 'reject conflicting output paths before encoding');
  const withinFileBudget = { ...tooMany, assets: tooMany.assets.slice(0, -1) };
  await assert.rejects(
    compileGamePack(withinFileBudget, assets, artifacts, {
      fingerprint: 'boundary',
      encode: async () => {
        throw failure;
      },
    }),
    (error) => error === failure,
  );
};

const main = async () => {
  await checkGameAudioFailure();
  await checkBoundedGameAudio();
  await checkGameAudioCodecModes();
  console.log('game audio: shared encode bound, drain on failure, preflight, and byte parity ok');
};
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

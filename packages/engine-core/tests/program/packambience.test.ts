import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BuildFailure, type CatalogAsset } from '../../../asset-build/src/bundle/contract';
import { compileNodePackWithCache } from '../../../asset-build/src/node/packCache';
import type { WorldAmbienceAdapter } from '../../../asset-build/src/packs/game/contract';
import { digest } from '../../../asset-build/src/shared/digest';
import type { GameAssetPack } from '@ashfox/engine-core/exports/nonWorld';

const manifest = {
  path: 'assets/isle/isle.world.json',
  bytes: new TextEncoder().encode('{}'),
};
const world: CatalogAsset<'world'> = {
  id: 'isle',
  kind: 'world',
  directory: 'assets/isle',
  files: [
    { path: manifest.path, sha256: digest(manifest.bytes), byteLength: manifest.bytes.byteLength },
  ],
  metadata: {
    size: 64,
    chunkSize: 64,
    chunkCount: 1,
    seaLevel: 0,
    settlementCount: 0,
    roadCount: 0,
    riverCount: 0,
    scatterCount: 0,
  },
};
const pack: GameAssetPack = {
  name: 'world_pack',
  format: 'game_assets',
  directory: 'packs/world',
  unitsPerMeter: 1,
  pixelsPerUnit: 16,
  spriteFilter: 'nearest',
  audio: 'wav',
  archive: false,
  assets: [{ id: 'isle', source: world.id, path: 'isle' }],
};

const testWorldAdapterCacheIsolation = async (): Promise<void> => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'ashfox-pack-'));
  try {
    const cache = { directory, enabled: true, fingerprint: 'pack-ambience-test' };
    const compile = (adapter?: WorldAmbienceAdapter) =>
      compileNodePackWithCache(
        pack,
        [world],
        [manifest],
        [],
        cache,
        async () => assert.fail('Unexpected Vorbis encoder'),
        false,
        new Map(),
        adapter,
      );
    let manifestReads = 0;
    const adapter: WorldAmbienceAdapter = {
      readManifestAmbience: () => {
        manifestReads += 1;
        return undefined;
      },
      resolveWorldAmbience: () => assert.fail('Unexpected ambience resolution'),
      compileAmbienceSoundAssets: () => assert.fail('Unexpected ambience synthesis'),
    };
    const packed = await compile(adapter);
    const cached = await compile(adapter);
    const normalizeBytes = (files: typeof packed) =>
      files.map((file) => ({ ...file, bytes: Buffer.from(file.bytes) }));
    assert.deepEqual(normalizeBytes(cached), normalizeBytes(packed));
    assert.equal(manifestReads, 1, 'second build should hit the adapter-enabled cache');
    await assert.rejects(
      compile(),
      (error: unknown) => error instanceof BuildFailure && error.code === 'pack.domain-unavailable',
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

const pending = testWorldAdapterCacheIsolation();
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (bucket) bucket.push(pending);
else {
  pending.catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

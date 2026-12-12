import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';
import type { DirectoryPack, GameAssetPack, JavaResourcePack } from '@ashfox/engine-core';
import type {
  Artifact,
  CompiledBundle,
  Snapshot,
} from '../../../../packages/asset-build/src/bundle/contract';
import {
  finalizeNodeBundle,
  type ResolvedBuildEntry,
} from '../../../../packages/asset-build/src/node/bundleCache';
import type { DiskCacheContext } from '../../../../packages/asset-build/src/node/diskCache';
import type {
  PlannedEntry,
  WorkspaceExecutionPlan,
} from '../../../../packages/asset-build/src/node/entryPlan';
import { listFiles } from '../../../../packages/asset-build/src/node/paths';
import { entrySelectorKey } from '../../../../packages/asset-build/src/node/planLayout';
import { publishBundle } from '../../../../packages/asset-build/src/node/publish';
import { readSnapshot } from '../../../../packages/asset-build/src/node/snapshot';
import { verifyBundle, verifyCurrent } from '../../../../packages/asset-build/src/node/verify';
import { verifyReceiptFiles } from '../../../../packages/asset-build/src/node/verifyAssets';
import { archivePack } from '../../../../packages/asset-build/src/packs/archive';
import { digest, json } from '../../../../packages/asset-build/src/shared/digest';
import { encodeRgbaBufferPng } from '../../../../packages/engine-core/src/audit/sprite/sheet';

const FILE_BYTES = 128 * 1024 * 1024;
const FILE_COUNT = 8192;
const budgetError = (message: RegExp) => ({ code: 'output.budget', message });
const empty = new Uint8Array(0);
const image = encodeRgbaBufferPng(new Uint8Array(64 * 64 * 4), 64, 64);

const checkArchiveSize = (temp: string): void => {
  const payload = new Uint8Array(FILE_BYTES + 1);
  const names = ['a.bin', '한글.bin'];
  const overhead = 22 + names.reduce((sum, name) => sum + 30 + 46 + 2 * Buffer.byteLength(name), 0);
  const first = { path: names[0]!, bytes: payload.subarray(0, FILE_BYTES / 2) };
  const last = {
    path: names[1]!,
    bytes: payload.subarray(0, FILE_BYTES / 2 - overhead),
  };
  const result = archivePack('size', 'resource-pack', true, [first, last], 0);
  const archive = result.at(-1)!;
  assert.equal(archive.path, 'size.zip');
  assert.equal(archive.bytes.byteLength, FILE_BYTES, 'ZIP headers and UTF-8 names count exactly');
  const directory = fs.mkdtempSync(path.join(temp, 'size-verify-'));
  try {
    fs.writeFileSync(path.join(directory, archive.path), archive.bytes);
    fs.writeFileSync(path.join(directory, 'receipt.json'), '');
    const record = { path: archive.path, sha256: digest(archive.bytes), byteLength: FILE_BYTES };
    assert.equal(verifyReceiptFiles(directory, [record], new Map()).names.length, 1);
    assert.throws(
      () => verifyReceiptFiles(directory, [{ ...record, byteLength: FILE_BYTES + 1 }], new Map()),
      budgetError(/size\.zip: file has 134217729 bytes/),
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
  const over = [first, { ...last, bytes: payload.subarray(0, last.bytes.length + 1) }];
  assert.throws(
    () => archivePack('size', 'resource-pack', true, over, 0),
    budgetError(/size\.zip: file has 134217729 bytes/),
  );
  assert.equal(archivePack('size', 'resource-pack', false, over, 0).length, 2);
  // Without ZIP there is no aggregate payload limit, only the published per-file limit.
  const exact = ['a.bin', 'b.bin', 'c.bin'].map((name) => ({
    path: name,
    bytes: payload.subarray(0, FILE_BYTES),
  }));
  assert.equal(archivePack('size', 'resource-pack', false, exact, 0).length, 3);
  for (const archive of [false, true]) {
    assert.throws(
      () =>
        archivePack('size', 'resource-pack', archive, [{ path: 'large.bin', bytes: payload }], 0),
      budgetError(/size: large\.bin: file has 134217729 bytes/),
    );
  }
};

const java: JavaResourcePack = {
  name: 'first',
  format: 'minecraft_java',
  directory: 'dist/first',
  minecraftVersion: '26.2',
  metadata: {
    format: 'range',
    description: 'Budget fixture',
    minFormat: [88, 0],
    maxFormat: [88, 0],
  },
  itemDefinitions: 'modern',
  archive: false,
  icon: null,
  models: [],
  items: [],
  sounds: [],
};
const game: GameAssetPack = {
  name: 'second',
  format: 'game_assets',
  directory: 'dist/second',
  archive: false,
  audio: 'wav',
  unitsPerMeter: 16,
  pixelsPerUnit: 16,
  spriteFilter: 'nearest',
  assets: [],
};
const exportFiles = (count: number): Artifact[] =>
  Array.from({ length: count }, (_, i) => ({
    path: `file${i.toString().padStart(4, '0')}.bin`,
    bytes: empty,
  }));

const finalize = (
  snapshot: Snapshot,
  packs: readonly DirectoryPack[],
  count: number,
  cache: DiskCacheContext,
): Promise<CompiledBundle> => {
  const target = snapshot.config.exports[0]!;
  const bulk = { ...target, name: 'bulk', directory: 'dist/bulk' };
  const exports = count > 1 ? [target, bulk] : [target];
  const config = { ...snapshot.config, exports, packs };
  const entry: PlannedEntry = {
    kind: 'sprite',
    entry: target.entry,
    sourcePath: snapshot.files[0]!.path,
    closurePaths: [],
    files: snapshot.files,
    subConfigJson: '{}',
    closureHash: snapshot.hash,
  };
  const plan: WorkspaceExecutionPlan = {
    ok: true,
    config,
    files: snapshot.files,
    sourceHash: snapshot.hash,
    buildKey: snapshot.hash,
    entries: [entry],
    fileHashByPath: new Map(),
    hookSchemas: [],
  };
  const resolved: ResolvedBuildEntry = {
    state: 'built',
    entry,
    productKind: 'sprite',
    metadata: { width: 64, height: 64, profile: 'item' },
    targets: [
      { targetName: target.name, files: [{ path: `${target.name}.png`, bytes: image }] },
      { targetName: bulk.name, files: exportFiles(count - 1) },
    ],
  };
  return finalizeNodeBundle(
    { ...snapshot, config },
    plan,
    new Map([[entrySelectorKey(target.entry), resolved]]),
    snapshot.hash,
    'pack-budget',
    cache,
  );
};

const verifyExactCount = (temp: string, bundle: CompiledBundle): void => {
  const directory = fs.mkdtempSync(path.join(temp, 'count-verify-'));
  try {
    for (const file of bundle.artifacts) {
      const target = path.join(directory, file.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, file.bytes);
    }
    fs.writeFileSync(path.join(directory, 'receipt.json'), json(bundle.receipt));
    assert.equal(listFiles(directory).length, FILE_COUNT);
    assert.equal(verifyBundle(directory, bundle.bundleHash).receipt.files.length, FILE_COUNT - 1);
    const additional = { path: 'extra.bin', sha256: digest(empty), byteLength: 0 };
    assert.throws(
      () => verifyReceiptFiles(directory, [...bundle.receipt.files, additional], new Map()),
      budgetError(/bundle has 8193 files, maximum 8192/),
    );
    fs.writeFileSync(path.join(directory, additional.path), empty);
    assert.throws(() => listFiles(directory), budgetError(/bundle has 8193 files, maximum 8192/));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
};

const checkPublicationFailure = (
  snapshot: Snapshot,
  bundle: CompiledBundle,
  artifacts: readonly Artifact[],
  diagnostic: RegExp,
): void => {
  const fault = mock.method(fs, 'mkdtempSync', () => {
    throw new Error('Budget failures must not stage a pending directory');
  });
  try {
    assert.throws(() => publishBundle(snapshot, { ...bundle, artifacts }), budgetError(diagnostic));
    assert.equal(fault.mock.callCount(), 0);
  } finally {
    fault.mock.restore();
  }
};

const checkCombinedCounts = async (temp: string): Promise<void> => {
  const source = path.join(temp, 'seed_pouch.ashfox');
  fs.copyFileSync(
    path.resolve(__dirname, '../../../../docs/showcase/assets/sprites/seed_pouch.ashfox'),
    source,
  );
  const snapshot = readSnapshot(source);
  const output = path.join(snapshot.root, snapshot.config.build.directory);
  const cache: DiskCacheContext = {
    enabled: true,
    directory: path.join(temp, 'cache'),
    fingerprint: digest('pack-budget'),
  };
  const cold = { ...cache, enabled: false };
  const prior = await finalize(snapshot, [], 1, cold);
  publishBundle(snapshot, prior);
  const pointer = fs.readFileSync(path.join(output, 'current.json'), 'utf8');
  const assertPrior = () => {
    assert.equal(fs.readFileSync(path.join(output, 'current.json'), 'utf8'), pointer);
    assert.equal(verifyCurrent(output).bundleHash, prior.bundleHash);
  };
  for (const archive of [false, true]) {
    const source = snapshot.config.exports[0]!.name;
    const packs = [
      { ...java, icon: source },
      { ...game, archive, assets: [{ id: 'sprite', source, path: 'sprites/sprite' }] },
    ];
    // Two pack manifests, two copied PNGs, optional ZIP, catalog and receipt.
    const exportCount = FILE_COUNT - 6 - Number(archive);
    const exact = await finalize(snapshot, packs, exportCount, cache);
    assert.equal(exact.artifacts.length, FILE_COUNT - 1);
    assert.equal(exact.catalog.assets.at(-1)!.files.length, 2 + Number(archive));
    verifyExactCount(temp, exact);
    assert.equal(
      (await finalize(snapshot, packs, exportCount, cache)).bundleHash,
      exact.bundleHash,
    );
    assert.equal(
      fs.readdirSync(cache.directory).filter((name) => name.endsWith('.bin')).length,
      archive ? 3 : 2,
    );
    for (const context of [cold, cache]) {
      await assert.rejects(
        () => finalize(snapshot, packs, exportCount + 1, context),
        budgetError(/second: bundle has 8193 files, maximum 8192/),
      );
      assertPrior();
    }
    checkPublicationFailure(
      snapshot,
      exact,
      [...exact.artifacts, { path: 'extra.bin', bytes: empty }],
      /bundle has 8193 files, maximum 8192/,
    );
    assertPrior();
  }
  checkPublicationFailure(
    snapshot,
    prior,
    [...prior.artifacts, { path: 'large.bin', bytes: new Uint8Array(FILE_BYTES + 1) }],
    /large\.bin: file has 134217729 bytes/,
  );
  assertPrior();
};

const main = async (): Promise<void> => {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-pack-budget-')));
  try {
    checkArchiveSize(temp);
    await checkCombinedCounts(temp);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

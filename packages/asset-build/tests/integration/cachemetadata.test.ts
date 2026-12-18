import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { checkNodeSnapshot, compileNodeBundle, type CompiledBundle } from '@ashfox/asset-build';
import { cacheShape } from '../../../../packages/asset-build/src/node/cacheShape';
import {
  readCacheBinary,
  readCacheJson,
  writeCacheBinary,
  writeCacheJson,
  type DiskCacheContext,
} from '../../../../packages/asset-build/src/node/diskCache';
import { fixture } from './support/cachefixture';
import { withTempDir } from './support/workspace';

const TOOLCHAIN = 'cache-metadata-test:1';

const assertReaderBoundary = (directory: string): void => {
  const cache = { directory, fingerprint: 'test', enabled: true };
  const shape = cacheShape.record({
    name: cacheShape.text,
    sizes: cacheShape.array(cacheShape.count),
  });
  const meta = { name: 'test', sizes: [1, 2] as readonly number[] };
  const blobs = [new Uint8Array([1]), new Uint8Array([2, 3])];
  const binary: Parameters<typeof readCacheBinary<typeof meta>>[2] = (
    value,
    layout,
  ): value is typeof meta =>
    shape(value) &&
    layout.count === value.sizes.length &&
    value.sizes.every((size, i) => size === layout.byteLength(i));
  const stale = new Date(Date.now() - 120_000);
  const files = ['json', 'bin'].map((ext) => path.join(directory, `shape.${ext}`));
  for (const invalid of [null, {}, { name: 1, sizes: [1, 2] }, { ...meta, extra: true }]) {
    writeCacheJson(cache, 'shape', invalid);
    writeCacheBinary(cache, 'shape', invalid, blobs);
    for (const file of files) fs.utimesSync(file, stale, stale);
    const times = files.map((file) => fs.statSync(file).mtimeMs);
    assert.equal(readCacheJson(cache, 'shape', shape), null);
    assert.equal(readCacheBinary(cache, 'shape', binary), null);
    assert.deepEqual(
      files.map((file) => fs.statSync(file).mtimeMs),
      times,
      'invalid metadata must not count as a hit',
    );
  }
  for (const invalidBlobs of [[], [...blobs, new Uint8Array(0)], [blobs[1]!, blobs[0]!]]) {
    writeCacheBinary(cache, 'shape', meta, invalidBlobs);
    assert.equal(readCacheBinary(cache, 'shape', binary), null);
  }
  writeCacheJson(cache, 'shape', meta);
  writeCacheBinary(cache, 'shape', meta, blobs);
  const reject = (_value: unknown): _value is never => {
    throw new Error('decoder rejection');
  };
  assert.equal(readCacheJson(cache, 'shape', reject), null);
  assert.equal(readCacheBinary(cache, 'shape', reject), null);
  assert.deepEqual(readCacheJson(cache, 'shape', shape), meta);
  const hit = readCacheBinary(cache, 'shape', binary);
  assert.ok(hit && hit.blobs.length === blobs.length);
  assert.deepEqual(hit.meta, meta);
  blobs.forEach((b, i) => assert.equal(Buffer.compare(hit.blobs[i]!, b), 0));
};

interface CacheRecord {
  readonly file: string;
  readonly key: string;
  readonly meta: Readonly<Record<string, unknown>>;
  readonly blobs?: readonly Uint8Array[];
  readonly bytes: Buffer;
}

const records = (directory: string): CacheRecord[] =>
  fs
    .readdirSync(directory)
    .filter((name) => /\.(bin|json)$/u.test(name))
    .sort()
    .map((name) => {
      const file = path.join(directory, name);
      const bytes = fs.readFileSync(file);
      const key = path.basename(name, path.extname(name));
      if (name.endsWith('.json')) {
        const meta: unknown = JSON.parse(bytes.toString('utf8'));
        assert.ok(cacheShape.object(meta));
        return { file, key, meta, bytes };
      }
      assert.equal(bytes.toString('ascii', 0, 8), 'ASHFCAC1');
      const metaLength = bytes.readUInt32LE(8);
      const count = bytes.readUInt32LE(12);
      const header = 16 + count * 4;
      let offset = header + metaLength;
      const meta: unknown = JSON.parse(bytes.toString('utf8', header, offset));
      assert.ok(cacheShape.object(meta));
      const blobs = Array.from({ length: count }, (_, i) => {
        const end = offset + bytes.readUInt32LE(16 + 4 * i);
        const blob = bytes.subarray(offset, end);
        offset = end;
        return blob;
      });
      assert.equal(offset, bytes.length);
      return { file, key, meta, bytes, blobs };
    });

const family = (entry: CacheRecord): string => {
  const { meta } = entry;
  if (entry.blobs) {
    if ('targets' in meta) return String(meta.productKind);
    if ('sounds' in meta) return 'sound';
    if (meta.productKind === 'sprite') return 'sprite';
    if ('files' in meta) return 'pack';
    if ('glbCount' in meta) return 'glb-stage';
    if ('ok' in meta) return 'ogg';
  }
  if ('productKind' in meta) return 'build-check';
  if ('kind' in meta && 'entry' in meta) return 'check';
  if ('entryId' in meta) return 'sound-prep';
  if ('sourceHash' in meta) return 'identity';
  if ('ok' in meta) return 'mod-success';
  return entry.key.split(/-[a-f0-9]{64}$/u)[0]!;
};

const SELECTED_FIELD: Readonly<Record<string, string>> = {
  model: 'targets',
  sprite: 'files',
  structure: 'targets',
  vfx: 'targets',
  world: 'targets',
  sound: 'sounds',
  pack: 'files',
  'glb-stage': 'sharedPaths',
  ogg: 'ok',
  'sound-prep': 'resolvedRecipe',
  check: 'entry',
};
type Damage = 'missing' | 'wrong-type' | 'extra-blob' | 'short-blob';

const damage = (cache: DiskCacheContext, entry: CacheRecord, mode: Damage): void => {
  const key = SELECTED_FIELD[family(entry)] ?? Object.keys(entry.meta)[0]!;
  const badMeta =
    mode === 'missing'
      ? /^[a-f0-9]{64}$/u.test(key)
        ? { ...entry.meta, ['0'.repeat(64)]: null }
        : Object.fromEntries(Object.entries(entry.meta).filter(([f]) => f !== key))
      : {
          ...entry.meta,
          [key]: Array.isArray(entry.meta[key])
            ? [{}]
            : key === 'resolvedRecipe' || key === 'entry'
              ? {}
              : null,
        };
  if (!entry.blobs) {
    if (mode === 'missing' || mode === 'wrong-type') writeCacheJson(cache, entry.key, badMeta);
    return;
  }
  const blobs =
    mode === 'extra-blob'
      ? [...entry.blobs, new Uint8Array([1])]
      : mode === 'short-blob'
        ? [entry.blobs[0]!.subarray(0, 0), ...entry.blobs.slice(1)]
        : entry.blobs;
  writeCacheBinary(
    cache,
    entry.key,
    mode === 'missing' || mode === 'wrong-type' ? badMeta : entry.meta,
    blobs,
  );
};

const assertBundleParity = (actual: CompiledBundle, expected: CompiledBundle): void => {
  assert.equal(actual.bundleHash, expected.bundleHash);
  assert.deepEqual(actual.receipt, expected.receipt);
  assert.deepEqual(actual.catalog, expected.catalog);
  assert.deepEqual(actual.warnings, expected.warnings);
  assert.deepEqual(actual.sdk, expected.sdk);
  assert.equal(actual.artifacts.length, expected.artifacts.length);
  actual.artifacts.forEach((file, i) => {
    assert.equal(file.path, expected.artifacts[i]!.path);
    assert.equal(Buffer.compare(file.bytes, expected.artifacts[i]!.bytes), 0, file.path);
  });
};

const assertRestored = (entries: readonly CacheRecord[]): void => {
  for (const entry of entries) {
    assert.equal(
      Buffer.compare(fs.readFileSync(entry.file), entry.bytes),
      0,
      `cache not restored: ${family(entry)}`,
    );
  }
};

const omitTargetArtifact = (cache: DiskCacheContext, entry: CacheRecord, suffix: string): void => {
  assert.ok(entry.blobs);
  const isSprite = entry.meta.productKind === 'sprite';
  const target = isSprite
    ? null
    : (() => {
        const { targets } = entry.meta;
        assert.ok(cacheShape.array(cacheShape.object)(targets) && targets.length === 1);
        return targets[0]!;
      })();
  const files = isSprite ? entry.meta.files : target!.files;
  assert.ok(cacheShape.array(cacheShape.object)(files));
  const index = files.findIndex((f) =>
    isSprite ? f.suffix === suffix : typeof f.path === 'string' && f.path.endsWith(suffix),
  );
  assert.ok(index >= 0 && files.length > 1 && entry.blobs.length === files.length, suffix);
  const kept = files.filter((_, i) => i !== index);
  const nextMeta = isSprite
    ? { ...entry.meta, files: kept }
    : { ...entry.meta, targets: [{ ...target, files: kept }] };
  writeCacheBinary(
    cache,
    entry.key,
    nextMeta,
    entry.blobs.filter((_, i) => i !== index),
  );
};

const assertDeliveryRecovery = async (
  verify: () => Promise<void>,
  cache: DiskCacheContext,
  entries: readonly CacheRecord[],
): Promise<void> => {
  const structure = entries.find((e) => family(e) === 'structure')!;
  assert.ok(structure.blobs && cacheShape.object(structure.meta.metadata));
  const { zoneCount: _z, ...incomplete } = structure.meta.metadata;
  for (const malformed of [incomplete, { width: 64, height: 64, profile: 'item' }]) {
    writeCacheBinary(
      cache,
      structure.key,
      { ...structure.meta, metadata: malformed },
      structure.blobs,
    );
    await verify();
    assertRestored([structure]);
  }
  const panel = entries.find(
    (e) =>
      family(e) === 'sprite' &&
      cacheShape.object(e.meta.metadata) &&
      e.meta.metadata.profile === 'ui_9slice',
  )!;
  const model = entries.find(
    (e) =>
      family(e) === 'model' &&
      cacheShape.array(cacheShape.object)(e.meta.targets) &&
      e.meta.targets[0]?.targetName === 'tideline_heron',
  )!;
  const omissions: [CacheRecord, string][] = [
    [model, '.glb'],
    [structure, '.structure.json'],
    [panel, '.sprite.json'],
    [entries.find((e) => family(e) === 'vfx')!, '.particle.json'],
    [entries.find((e) => family(e) === 'world')!, '.height.bin'],
  ];
  for (const [entry, suffix] of omissions) omitTargetArtifact(cache, entry, suffix);
  await verify();
  assertRestored(omissions.map(([entry]) => entry));
  await verify();
};

const assertRecovery = async (
  directory: string,
  entries: readonly CacheRecord[],
  verify: () => Promise<void>,
  kind: 'build' | 'check',
) => {
  const products = entries.filter((e) => (kind === 'build' ? e.blobs : family(e) === 'check'));
  assert.ok(products.length >= 2);
  const timestamps = () => products.map((e) => fs.statSync(e.file).mtimeMs);
  const times = timestamps();
  await verify();
  assert.deepEqual(timestamps(), times, `valid ${kind} records should stay warm`);
  const cache = { enabled: true, directory, fingerprint: 'test' };
  const modes: readonly Damage[] =
    kind === 'build'
      ? ['missing', 'wrong-type', 'extra-blob', 'short-blob']
      : ['missing', 'wrong-type'];
  for (const mode of modes) {
    for (const entry of entries) damage(cache, entry, mode);
    await verify();
    assertRestored(entries);
  }
};

const EXPECTED_FAMILIES = [
  'model',
  'sprite',
  'structure',
  'vfx',
  'world',
  'sound',
  'pack',
  'glb-stage',
  'ogg',
  'build-check',
  'sound-prep',
  'identity',
  'mod-success',
  'mod-files-v3',
  'meta',
  'hook-source',
] as const;

const assertBuildRecovery = async (
  snapshot: ReturnType<typeof fixture>,
  directory: string,
): Promise<void> => {
  const cache = { enabled: true, directory, fingerprint: 'test' };
  const options = {
    cacheDir: directory,
    sdk: ['three'] as const,
    settings: { blocks: { tilePx: 16 as const } },
  };
  const baseline = await compileNodeBundle(snapshot, TOOLCHAIN, undefined, options);
  const entries = records(directory);
  const families = new Set(entries.map(family));
  for (const expected of EXPECTED_FAMILIES) {
    assert.ok(families.has(expected), `missing cache family: ${expected}; have ${[...families]}`);
  }
  const verify = async () =>
    assertBundleParity(await compileNodeBundle(snapshot, TOOLCHAIN, undefined, options), baseline);
  await assertRecovery(directory, entries, verify, 'build');
  await assertDeliveryRecovery(verify, cache, entries);

  // Renamed sprite export target must hit the existing canonical sprite cache envelope.
  const spriteEntry = entries.find((e) => family(e) === 'sprite')!;
  const spriteMtime = fs.statSync(spriteEntry.file).mtimeMs;
  const renamedConfig = {
    ...snapshot.config,
    exports: snapshot.config.exports.map((e) =>
      e.name === 'stitched_panel' ? { ...e, name: 'stitched_panel_renamed' } : e,
    ),
    packs: [],
  };
  const renamedWarm = await compileNodeBundle(
    { ...snapshot, configuration: JSON.stringify(renamedConfig), config: renamedConfig },
    TOOLCHAIN,
    undefined,
    options,
  );
  assert.equal(
    fs.statSync(spriteEntry.file).mtimeMs,
    spriteMtime,
    'renamed sprite target hits cache',
  );
  assert.ok(
    renamedWarm.artifacts.some(
      (a) => a.path === 'assets/stitched_panel_renamed/stitched_panel_renamed.png',
    ),
  );
};

withTempDir('ashfox-cache-meta-', async (temp) => {
  assertReaderBoundary(path.join(temp, 'reader'));
  await assertBuildRecovery(
    fixture(path.join(temp, 'workspace'), 'build'),
    path.join(temp, 'build-cache'),
  );
  const checkSnap = fixture(path.join(temp, 'check'), 'check');
  const checkDir = path.join(temp, 'check-cache');
  const baseline = await checkNodeSnapshot(checkSnap, undefined, { cacheDir: checkDir });
  await assertRecovery(
    checkDir,
    records(checkDir),
    async () =>
      assert.deepEqual(
        await checkNodeSnapshot(checkSnap, undefined, { cacheDir: checkDir }),
        baseline,
      ),
    'check',
  );
  console.log('disk-cache metadata: closed shapes, blob boundaries, warm hits and cold parity ok');
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

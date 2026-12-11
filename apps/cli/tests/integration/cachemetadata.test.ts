import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cacheShape } from '../../../../packages/asset-build/src/node/cacheShape';
import {
  checkNodeSnapshot,
  compileNodeBundle,
  readSnapshot,
  type CompiledBundle,
} from '@ashfox/asset-build';
import {
  readCacheBinary,
  readCacheJson,
  writeCacheBinary,
  writeCacheJson,
  type DiskCacheContext,
} from '../../../../packages/asset-build/src/node/diskCache';

const ROOT = path.resolve(__dirname, '../../../..');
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
    value.sizes.every((size, index) => size === layout.byteLength(index));
  const stale = new Date(Date.now() - 120_000);
  for (const invalid of [
    null,
    [],
    {},
    { name: 1, sizes: [1, 2] },
    { ...meta, sizes: [1, 'bad'] },
    { ...meta, extra: true },
  ]) {
    writeCacheJson(cache, 'shape', invalid);
    writeCacheBinary(cache, 'shape', invalid, blobs);
    const files = ['json', 'bin'].map((ext) => path.join(directory, `shape.${ext}`));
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
  for (const invalidBlobs of [
    [],
    blobs.slice(1),
    [...blobs, new Uint8Array(0)],
    [blobs[1]!, blobs[0]!],
  ]) {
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
  assert.ok(hit);
  assert.deepEqual(hit.meta, meta);
  assert.equal(hit.blobs.length, blobs.length);
  for (let i = 0; i < blobs.length; i++) assert.equal(Buffer.compare(hit.blobs[i]!, blobs[i]!), 0);
};

const fixture = (directory: string) => {
  const groups = [
    { name: 'models', names: ['wall_lantern', 'farm_crate', 'street_bollard'], format: 'glb' },
    { name: 'sprites', names: ['iron_sword', 'ui_inventory_panel'], format: 'png' },
    { name: 'sounds', names: ['claw_hit'], format: 'wav' },
    { name: 'structures', names: ['oak_sapling'], format: 'glb' },
    { name: 'vfx', names: ['heal_pulse'], format: 'glb' },
    { name: 'worlds', names: ['mist_sky'], format: 'glb' },
  ];
  for (const group of groups) {
    const dest = path.join(directory, 'assets', group.name);
    fs.mkdirSync(dest, { recursive: true });
    for (const name of group.names) {
      let source =
        name === 'mist_sky'
          ? `ashfox 1
world mist_sky {
  terrain { size = 64u; chunk_size = 32u; seed = 5; }
  region peak { landform = continent; at = (0, 0); radius = 32; elevation = 18; climate = temperate; }
}`
          : fs.readFileSync(
              path.join(ROOT, 'showcase/assets', group.name, `${name}.ashfox`),
              'utf8',
            );
      if (name === 'farm_crate') {
        source = source
          .replace('model farm_crate {', 'model farm_crate {\n  import "shared/tints" as local;')
          .replace('prop.YardFarmParams.stave_base', 'local.CacheTint.tint');
      }
      fs.writeFileSync(path.join(dest, `${name}.ashfox`), source);
    }
  }
  fs.mkdirSync(path.join(directory, 'assets/module/shared'), { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'assets/module/shared/tints.ashfox'),
    'ashfox 1\nmodule tints { export design CacheTint { tint: color = #755033; } }\n',
  );
  const exports = groups.flatMap((group) =>
    group.names
      .filter((name) => name !== 'street_bollard')
      .map((name) => ({
        name,
        entry: { packageName: group.name, entryName: name },
        format: group.format,
        directory: `dist/${name}`,
      })),
  );
  const configuration = {
    format: 'ashfox-workspace',
    version: 2,
    name: 'cache_metadata',
    packages: [
      ...groups.map((group) => ({
        name: group.name,
        root: `assets/${group.name}`,
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: group.names.map((name) => ({ name, path: `${name}.ashfox` })),
          modules: [],
          dependencies: group.name === 'models' ? [{ name: 'shared' }] : [],
        },
      })),
      {
        name: 'shared',
        root: 'assets/module/shared',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: [],
          modules: [{ subpath: './tints', path: 'tints.ashfox' }],
          dependencies: [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports,
    packs: [
      {
        name: 'game',
        format: 'game_assets',
        directory: 'dist/game',
        archive: true,
        audio: 'ogg',
        unitsPerMeter: 1,
        pixelsPerUnit: 16,
        spriteFilter: 'nearest',
        assets: exports
          .filter((entry) => ['models', 'sprites', 'sounds'].includes(entry.entry.packageName))
          .map((entry) => ({
            id: entry.name,
            source: entry.name,
            path: `assets/${entry.name}`,
          })),
      },
    ],
  };
  const target = path.join(directory, '.ashfoxworkspace');
  fs.writeFileSync(target, JSON.stringify(configuration));
  return readSnapshot(target);
};

interface CacheRecord {
  readonly file: string;
  readonly key: string;
  readonly meta: Readonly<Record<string, unknown>>;
  readonly blobs?: readonly Uint8Array[];
  readonly bytes: Buffer;
}

const parseRecord = (directory: string, name: string): CacheRecord => {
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
  const blobs = Array.from({ length: count }, (_, index) => {
    const end = offset + bytes.readUInt32LE(16 + 4 * index);
    const blob = bytes.subarray(offset, end);
    offset = end;
    return blob;
  });
  assert.equal(offset, bytes.length);
  return { file, key, meta, bytes, blobs };
};

const records = (directory: string): CacheRecord[] =>
  fs
    .readdirSync(directory)
    .filter((name) => /\.(bin|json)$/u.test(name))
    .sort()
    .map((name) => parseRecord(directory, name));

const family = (entry: CacheRecord): string => {
  if (entry.blobs) {
    if ('targets' in entry.meta) return String(entry.meta.productKind);
    if ('sounds' in entry.meta) return 'sound';
    if (entry.meta.productKind === 'sprite') return 'sprite';
    if ('files' in entry.meta) return 'pack';
    if ('glbCount' in entry.meta) return 'glb-stage';
    if ('ok' in entry.meta) return 'ogg';
  }
  if ('productKind' in entry.meta) return 'build-check';
  if ('kind' in entry.meta && 'entry' in entry.meta) return 'check';
  if ('entryId' in entry.meta) return 'sound-prep';
  if ('interfaceHash' in entry.meta) return 'package-interface';
  if ('hash' in entry.meta) return 'model-workspace';
  if ('sourceHash' in entry.meta) return 'identity';
  if ('ok' in entry.meta) return 'mod-success';
  return entry.key.split(/-[a-f0-9]{64}$/u)[0]!;
};

type Damage = 'missing' | 'wrong-type' | 'extra-blob' | 'short-blob';

const damage = (cache: DiskCacheContext, entry: CacheRecord, mode: Damage): void => {
  const selectedField: Readonly<Record<string, string>> = {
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
  const key = selectedField[family(entry)] ?? Object.keys(entry.meta)[0]!;
  const index = /^[a-f0-9]{64}$/u.test(key);
  const badMeta =
    mode === 'missing'
      ? index
        ? { ...entry.meta, ['0'.repeat(64)]: null }
        : Object.fromEntries(Object.entries(entry.meta).filter(([field]) => field !== key))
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
  for (let i = 0; i < actual.artifacts.length; i++) {
    const file = actual.artifacts[i]!;
    const reference = expected.artifacts[i]!;
    assert.equal(file.path, reference.path);
    assert.equal(Buffer.compare(file.bytes, reference.bytes), 0, file.path);
  }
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
  snapshot: ReturnType<typeof fixture>,
  cache: DiskCacheContext,
  baseline: CompiledBundle,
  entries: readonly CacheRecord[],
): Promise<void> => {
  const structure = entries.find((entry) => family(entry) === 'structure')!;
  assert.ok(structure.blobs);
  const metadata = structure.meta.metadata;
  assert.ok(cacheShape.object(metadata));
  const options = { cacheDir: cache.directory, sdk: ['three'] as const };
  const incomplete = ['zoneCount', 'lightCount', 'interactableCount'].map((field) => {
    assert.ok(Object.hasOwn(metadata, field));
    return Object.fromEntries(Object.entries(metadata).filter(([key]) => key !== field));
  });
  for (const malformed of [...incomplete, { width: 64, height: 64, profile: 'item' }]) {
    writeCacheBinary(
      cache,
      structure.key,
      { ...structure.meta, metadata: malformed },
      structure.blobs,
    );
    assertBundleParity(await compileNodeBundle(snapshot, TOOLCHAIN, undefined, options), baseline);
    assertRestored([structure]);
  }

  const panel = entries.find(
    (entry) =>
      family(entry) === 'sprite' &&
      cacheShape.object(entry.meta.metadata) &&
      entry.meta.metadata.profile === 'ui_9slice',
  )!;
  const model = entries.find(
    (entry) =>
      family(entry) === 'model' &&
      cacheShape.array(cacheShape.object)(entry.meta.targets) &&
      entry.meta.targets[0]?.targetName === 'wall_lantern',
  )!;
  const vfx = entries.find((entry) => family(entry) === 'vfx')!;
  const world = entries.find((entry) => family(entry) === 'world')!;
  for (const [entry, suffix] of [
    [model, '.glb'],
    [structure, '.structure.json'],
    [structure, '.glb'],
    [panel, '.png'],
    [panel, '.sprite.json'],
    [vfx, '.flipbook.json'],
    [vfx, '.particle.json'],
    [vfx, 'textures/particle/heal_pulse_cross_card.png'],
    [world, '.height.bin'],
    [world, 'textures/terrain_base.png'],
  ] as const) {
    omitTargetArtifact(cache, entry, suffix);
    assertBundleParity(await compileNodeBundle(snapshot, TOOLCHAIN, undefined, options), baseline);
    assertRestored([entry]);
    assertBundleParity(await compileNodeBundle(snapshot, TOOLCHAIN, undefined, options), baseline);
  }
};

const assertBuildRecovery = async (
  snapshot: ReturnType<typeof fixture>,
  directory: string,
): Promise<void> => {
  const cache = { enabled: true, directory, fingerprint: 'test' };
  const options = { cacheDir: directory, sdk: ['three'] as const };
  const baseline = await compileNodeBundle(snapshot, TOOLCHAIN, undefined, options);
  const entries = records(directory);
  const families = new Set(entries.map(family));
  for (const expected of [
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
    'package-interface',
    'model-workspace',
    'identity',
    'mod-success',
    'mod-files-v3',
    'meta',
    'hook-source',
  ]) {
    assert.ok(families.has(expected), `missing cache family: ${expected}; have ${[...families]}`);
  }
  const binary = entries.filter((entry) => entry.blobs);
  const times = binary.map((entry) => fs.statSync(entry.file).mtimeMs);
  assertBundleParity(await compileNodeBundle(snapshot, TOOLCHAIN, undefined, options), baseline);
  assert.deepEqual(
    binary.map((entry) => fs.statSync(entry.file).mtimeMs),
    times,
    'valid binary records should stay warm',
  );
  for (const mode of ['missing', 'wrong-type', 'extra-blob', 'short-blob'] as const) {
    for (const entry of entries) damage(cache, entry, mode);
    assertBundleParity(await compileNodeBundle(snapshot, TOOLCHAIN, undefined, options), baseline);
    assertRestored(entries);
  }
  await assertDeliveryRecovery(snapshot, cache, baseline, entries);
};

const assertCheckRecovery = async (
  snapshot: ReturnType<typeof fixture>,
  directory: string,
): Promise<void> => {
  const options = { cacheDir: directory };
  const baseline = await checkNodeSnapshot(snapshot, undefined, options);
  const entries = records(directory);
  const products = entries.filter((entry) => family(entry) === 'check');
  assert.ok(products.length >= 2);
  const times = products.map((entry) => fs.statSync(entry.file).mtimeMs);
  assert.deepEqual(await checkNodeSnapshot(snapshot, undefined, options), baseline);
  assert.deepEqual(
    products.map((entry) => fs.statSync(entry.file).mtimeMs),
    times,
    'valid check products should stay warm',
  );
  for (const mode of ['missing', 'wrong-type'] as const) {
    for (const entry of entries)
      damage({ enabled: true, directory, fingerprint: 'test' }, entry, mode);
    assert.deepEqual(await checkNodeSnapshot(snapshot, undefined, options), baseline);
    assertRestored(entries);
  }
};

const main = async (): Promise<void> => {
  const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-cache-meta-'));
  try {
    assertReaderBoundary(path.join(temp, 'reader'));
    const snapshot = fixture(path.join(temp, 'workspace'));
    await assertBuildRecovery(snapshot, path.join(temp, 'build-cache'));
    await assertCheckRecovery(snapshot, path.join(temp, 'check-cache'));
    console.log(
      'disk-cache metadata: closed shapes, blob boundaries, warm hits and cold parity ok',
    );
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

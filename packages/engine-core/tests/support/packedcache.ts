import { seededCatalog } from '../support/recipes';
import assert from 'node:assert/strict';

import { buildPackedStructureAtlases } from '../../src/compiler/structure/mesh/atlasLayers';
import { sha256ByteDigest } from '../../src/provenance/digest';
import {
  publishReadonly,
  readonlyByteCache,
  readonlyCache,
  type ReadonlyUint8Array,
} from '../../src/readonlyBuffer';

const makeViews = (...sizes: number[]) =>
  sizes.map((size) => publishReadonly(new Uint8Array(size)));

const verifyByteCacheBoundary = (): void => {
  const cache = readonlyByteCache(12, (views: readonly ReadonlyUint8Array[]) => views);
  const small = makeViews(1, 2);
  const large = makeViews(4, 5);
  cache.set('small', small);
  cache.set('large', large);
  assert.equal(cache.get('large'), large, 'an exact-budget insertion fits');
  assert.equal(cache.get('small'), small, 'a hit refreshes the oldest entry');

  const oversized = makeViews(7, 6);
  cache.set('oversized', oversized);
  assert.equal(cache.get('oversized'), undefined);
  const invalid = new Uint8Array(6);
  Object.defineProperty(invalid, 'buffer', {
    get: () => {
      throw new Error('digest failure');
    },
  });
  assert.throws(() => cache.set('invalid', [publishReadonly(invalid)]), /digest failure/);
  assert.equal(cache.get('invalid'), undefined);
  assert.equal(cache.get('large'), large, 'failed admission leaves residents intact');
  assert.equal(cache.get('small'), small);

  const fresh = makeViews(3);
  cache.set('fresh', fresh);
  assert.equal(cache.get('large'), undefined, 'evict least recently used, not first inserted');
  assert.equal(cache.get('small'), small);
  assert.equal(cache.get('fresh'), fresh);
  const whole = makeViews(12);
  cache.set('whole', whole);
  assert.equal(cache.get('small'), undefined);
  assert.equal(cache.get('fresh'), undefined, 'one insertion may evict multiple entries');
  assert.equal(cache.get('whole'), whole);

  cache.set('whole', small);
  cache.set('large', large);
  assert.equal(cache.get('whole'), small, 'replacement releases its previous weight');
  assert.equal(cache.get('large'), large);
  cache.set('large', oversized);
  assert.equal(cache.get('large'), undefined, 'oversized replacement cannot leave stale value');
  assert.equal(cache.get('whole'), small);

  // The diagnostic side table must not retain views after deletion either.
  const entries = new Map<string, readonly ReadonlyUint8Array[]>();
  const boundary = readonlyCache(entries, (views) => views);
  boundary.set('removed', large);
  boundary.delete('removed');
  assert.equal(boundary.get('removed'), undefined);
  entries.set('removed', large);
  assert.throws(() => boundary.get('removed'), /Missing published cache check for removed/);
};

const TILES = [
  'oak_planks',
  'smooth_stone',
  'chiseled_stone_bricks',
  'timber_trim',
  'oak_log_top',
  'spruce_log_top',
  'dark_oak_log_top',
  'crafting_top',
  'ladder',
  'chest',
  'oak_door',
  'spruce_door',
  'oak_trapdoor',
  'spruce_trapdoor',
  'scifi_rib',
  'brushed_metal',
];

const buildAtlas = (tileCount: number, seed: number, prefix: string) => {
  const bundle = buildPackedStructureAtlases(
    TILES.slice(0, tileCount).map((tileId) => ({ layer: 'opaque', tileId })),
    seededCatalog('oak_planks', seed),
    prefix,
  );
  const asset = bundle.textures[`${prefix}_opaque`]!;
  const { baseColor, metallicRoughness, normal } = asset.pbr!;
  const views = [baseColor!.rgba, metallicRoughness!.rgba, normal!.rgba];
  const bytes = views.reduce((total, view) => total + view.byteLength, 0);
  assert.equal(bytes, asset.width * asset.height * 4 * 3, 'count all three padded RGBA sheets');
  return { views, bytes, rects: bundle.rects };
};

type Atlas = ReturnType<typeof buildAtlas>;

const assertAtlasHit = (expected: Atlas, actual: Atlas): void => {
  assert.equal(actual.bytes, expected.bytes);
  for (let i = 0; i < expected.views.length; i++) {
    assert.ok(actual.views[i] === expected.views[i], 'a cache hit preserves native view identity');
  }
  assert.deepEqual(actual.rects, expected.rects);
};

const verifyMixedSheetEviction = (): void => {
  const mib = 1024 * 1024;
  const sizes = [16, 16, 16, 16, 16, 4, 1, 1];
  const build = (index: number) => buildAtlas(sizes[index]!, 4700 + index, 'perfcache_budget');
  const initial = sizes.slice(0, -1).map((_, index) => build(index));
  assert.deepEqual(
    initial.map((atlas) => atlas.bytes / mib),
    [12, 12, 12, 12, 12, 3, 0.75],
  );
  const resident = initial.reduce((total, atlas) => total + atlas.bytes, 0);
  assert.equal(resident, 63.75 * mib);
  for (const [index, atlas] of initial.entries()) assertAtlasHit(atlas, build(index));
  assertAtlasHit(initial[0]!, build(0)); // Keep the oldest insertion hot.
  const fresh = build(7);
  assert.ok(resident + fresh.bytes > 64 * mib);
  assertAtlasHit(fresh, build(7));
  for (const index of [0, 2, 3, 4, 5, 6]) assertAtlasHit(initial[index]!, build(index));

  const evicted = initial[1]!;
  const rebuilt = build(1);
  for (let i = 0; i < evicted.views.length; i++) {
    assert.ok(
      rebuilt.views[i] !== evicted.views[i],
      'byte pressure must evict a stale large atlas',
    );
    assert.equal(sha256ByteDigest(rebuilt.views[i]!), sha256ByteDigest(evicted.views[i]!));
  }
  assert.deepEqual(rebuilt.rects, evicted.rects);
  assertAtlasHit(rebuilt, build(1));
};

const verifyNoEntryCountCap = (): void => {
  // 65 independent 256x256 PBR sheets fit in 48.75 MiB, below the raster budget.
  const build = (index: number) => buildAtlas(1, 4700 + index, 'perfcache_count');
  const atlases = Array.from({ length: 65 }, (_, index) => build(index));
  for (const [index, atlas] of atlases.entries()) assertAtlasHit(atlas, build(index));
};

export const verifyPackedAtlasCache = (): void => {
  verifyByteCacheBoundary();
  verifyMixedSheetEviction();
  verifyNoEntryCountCap();
};

import assert from 'node:assert/strict';
import {
  clamp01,
  clampByte,
  crc32,
  nextPow2,
  smoothstep,
  smoothstep01,
} from '@ashfox/internal-contracts';
import { buildStructureTileTextures } from '../../src/compiler/structure/mesh/atlasLayers';
import { BatchStore, createBatchDraft } from '../../src/compiler/structure/mesh/batch';
import { cachedStructureTile } from '../../src/compiler/structure/mesh/tile';
import { tileMeanSrgb } from '../../src/compiler/structure/tiles/tileSemantics';
import { packCellKey, packVoxelKey } from '../../src/compiler/structure/tiles/voxelKey';
import { surfaceIndex } from '../../src/compiler/surface/surfaceLookup';
import { GrowableFloat32, GrowableFloat64, GrowableUint32 } from '../../src/math/typedBuffer';
import { cleanVec3, cleanZero } from '../../src/math/vec3';
import { testSurfaceCatalog } from '../support/look';
import { seededCatalog } from '../support/recipes';

assert.equal(clamp01(-0.5), 0);
assert.equal(clamp01(0.4), 0.4);
assert.equal(clamp01(1.5), 1);

assert.equal(clampByte(-10), 0);
assert.equal(clampByte(127.6), 128);
assert.equal(clampByte(300), 255);

assert.equal(nextPow2(0), 1);
assert.equal(nextPow2(1), 1);
assert.equal(nextPow2(5), 8);
assert.equal(nextPow2(12, 16), 16);
assert.equal(nextPow2(5000, 16, 4096), 4096);

assert.equal(smoothstep01(0), 0);
assert.equal(smoothstep01(0.5), 0.5);
assert.equal(smoothstep01(1), 1);
assert.equal(smoothstep(10, 20, 5), 0);
assert.equal(smoothstep(10, 20, 15), 0.5);
assert.equal(smoothstep(10, 20, 25), 1);

assert.equal(cleanZero(-1e-13), 0);
assert.equal(cleanZero(1e-9), 1e-9);
assert.equal(cleanZero(-5e-7, { epsilon: 1e-6, decimals: 6 }), 0);
assert.equal(cleanZero(1.2345678, { epsilon: 1e-6, decimals: 6 }), 1.234568);
assert.equal(cleanZero(-5e-11, { epsilon: 1e-10, scale: 1e9 }), 0);
assert.equal(cleanZero(0.1234567894, { epsilon: 1e-10, scale: 1e9 }), 0.123456789);

assert.deepEqual(cleanVec3([-1e-13, 2, 1e-13]), [0, 2, 0]);
const frozen = cleanVec3([-5e-11, 1.2345678904, 0], {
  epsilon: 1e-10,
  scale: 1e9,
  freeze: true,
});
assert.equal(Object.isFrozen(frozen), true);
assert.deepEqual(frozen, [0, 1.23456789, 0]);

// CRC32 standard vectors and slice bounds.
{
  assert.equal(crc32(new Uint8Array(0)), 0x00000000);
  const checkBytes = Uint8Array.from('123456789', (ch) => ch.charCodeAt(0));
  assert.equal(crc32(checkBytes), 0xcbf43926);
  const padded = new Uint8Array([0xaa, 0xbb, ...checkBytes, 0xcc]);
  assert.equal(crc32(padded, 2, 2 + checkBytes.length), 0xcbf43926);
  assert.equal(crc32(Uint8Array.from('IEND', (ch) => ch.charCodeAt(0))), 0xae426082);
}

// BatchStore layer+tile indexing and raw draft memoization.
{
  const store = new BatchStore();
  const oak = store.get('opaque', 'oak_planks');
  assert.equal(store.get('opaque', 'oak_planks'), oak);
  assert.equal(oak.textureId, 'struct_opaque_oak_planks');
  assert.equal(store.batches.get('opaque:struct_opaque_oak_planks'), oak);
  const em = store.get('emissive', 'oak_planks');
  assert.notEqual(em, oak);
  assert.equal(em.textureId, 'struct_emissive_oak_planks');
  assert.equal(
    store.get('translucent', 'stained_glass').textureId,
    'struct_translucent_stained_glass',
  );
  assert.equal(store.batches.size, 3);
  const raw = new BatchStore();
  let calls = 0;
  const make = () => {
    calls += 1;
    return createBatchDraft('opaque', '', '');
  };
  const first = raw.getOrCreateRaw('lod2', make);
  assert.equal(raw.getOrCreateRaw('lod2', make), first);
  assert.equal(calls, 1);
  const glass = raw.get('cutout', 'glass');
  assert.deepEqual([...raw.values()], [first, glass]);
}

// Growable typed buffers: Float32, Float64, Uint32 growth, subarray, truncate & quad indices.
{
  const f32 = new GrowableFloat32(4);
  assert.deepEqual([f32.length, f32.capacity], [0, 4]);
  f32.push(1.5);
  f32.push2(2.25, -3.5);
  f32.push3(4, 5, 6);
  assert.deepEqual([f32.length, f32.capacity], [6, 8]);
  assert.deepEqual(Array.from(f32.subarray()), [1.5, 2.25, -3.5, 4, 5, 6]);
  f32.pushArray([7, 8, 9, 10]);
  assert.deepEqual([f32.length, f32.capacity, f32.at(9)], [10, 16, 10]);
  f32.set(1, -1.25);
  f32.truncate(3);
  assert.deepEqual(f32.toArray(), [1.5, -1.25, -3.5]);
  f32.clear();
  assert.equal(f32.subarray().length, 0);

  const f64 = new GrowableFloat64(2);
  const precise = 0.05770654702647439;
  f64.push3(precise, -precise, Math.SQRT1_2);
  assert.equal(f64.subarray()[0], precise);
  f64.pushArray(new Float64Array([1e-12, 1e12]));
  assert.deepEqual([f64.length, f64.capacity, f64.at(3)], [5, 8, 1e-12]);

  const u32 = new GrowableUint32(4);
  u32.push(10);
  u32.push3(20, 30, 40);
  u32.pushQuadIndices(0, false);
  assert.deepEqual(u32.toArray().slice(4), [0, 1, 2, 0, 2, 3]);
  u32.pushQuadIndices(100, true);
  assert.deepEqual(u32.toArray().slice(10), [101, 102, 103, 101, 103, 100]);
  u32.pushOffset([0, 1, 2], 500);
  assert.deepEqual(u32.toArray().slice(16), [500, 501, 502]);
  u32.push(4294967295);
  assert.equal(u32.at(19), 4294967295);
}

// 3D voxelKey & 2D cellKey bit-packing, uniqueness and range guards.
{
  const seen3 = new Set<number>();
  for (const [x, y, z] of [
    [0, 0, 0],
    [-1, -1, -1],
    [1, 0, -1],
    [-1, 0, 1],
    [-131072, -65536, -131072],
    [131071, 65535, 131071],
    [-131072, 65535, 0],
    [131071, -65536, 0],
    [0, -65536, 131071],
    [-512, 255, 1024],
    [1024, -255, -512],
  ] as const) {
    const key = packVoxelKey(x, y, z);
    assert.ok(Number.isSafeInteger(key) && !seen3.has(key));
    seen3.add(key);
  }
  assert.equal(packVoxelKey(-131072, -65536, -131072), 0);
  assert.equal(packVoxelKey(131071, 65535, 131071), Number.MAX_SAFE_INTEGER);
  const grid = new Set<number>();
  for (let x = -6; x <= 6; x += 1)
    for (let y = -4; y <= 4; y += 1)
      for (let z = -6; z <= 6; z += 1) grid.add(packVoxelKey(x, y, z));
  assert.equal(grid.size, 13 * 9 * 13);
  for (const [x, y, z] of [
    [-131073, 0, 0],
    [131072, 0, 0],
    [0, -65537, 0],
    [0, 65536, 0],
    [0, 0, -131073],
    [0, 0, 131072],
    [1.5, 0, 0],
  ] as const) {
    assert.throws(() => packVoxelKey(x, y, z), RangeError);
  }
  const seen2 = new Set<number>();
  for (const [x, z] of [
    [0, 0],
    [-1, 1],
    [1, -1],
    [-33554432, -33554432],
    [33554431, 33554431],
    [-33554432, 33554431],
    [33554431, -33554432],
  ] as const) {
    const key = packCellKey(x, z);
    assert.ok(Number.isSafeInteger(key) && !seen2.has(key));
    seen2.add(key);
  }
  assert.throws(() => packCellKey(-33554433, 0), RangeError);
  assert.throws(() => packCellKey(0, 33554432), RangeError);
}

// Structure tile LRU caches: tileMeanSrgb, cachedStructureTile and buildStructureTileTextures.
{
  const cap = surfaceIndex(testSurfaceCatalog).size;
  const stone = (seed: number) => tileMeanSrgb('stone', seededCatalog('stone', 300000 + seed));
  const hot = stone(0),
    cold = stone(1);
  assert.ok(hot && cold);
  assert.notDeepEqual(hot, cold);
  const invariant = tileMeanSrgb('smooth_stone', testSurfaceCatalog);
  for (let seed = 2; seed < cap - 1; seed++) {
    stone(seed);
    assert.equal(tileMeanSrgb('smooth_stone', seededCatalog('stone', seed)), invariant);
  }
  assert.throws(() => tileMeanSrgb('unlisted_opaline_tile', testSurfaceCatalog), /Unknown surface/);
  assert.equal(stone(0), hot);
  assert.equal(stone(cap - 1), stone(cap - 1));
  assert.equal(stone(0), hot);
  const rebuilt = stone(1);
  assert.notEqual(rebuilt, cold);
  assert.deepEqual(rebuilt, cold);
  for (let seed = cap; seed < 2 * cap; seed++) stone(seed);
  assert.notEqual(stone(0), hot);
  assert.deepEqual(stone(0), hot);

  const surface = (seed: number) =>
    cachedStructureTile(seededCatalog('stone', 100000 + seed), 'stone', 128);
  const surfCap = Math.floor((64 * 1024 * 1024) / (128 * 128 * 33));
  const s0 = surface(0),
    s1 = surface(1);
  for (let i = 2; i < surfCap; i++) surface(i);
  assert.equal(surface(0), s0);
  assert.equal(surface(surfCap), surface(surfCap));
  assert.equal(surface(0), s0);
  assert.notEqual(surface(1), s1);
  assert.deepEqual(surface(1), s1);

  const tile = (seed: number) =>
    buildStructureTileTextures(
      [{ layer: 'opaque', tileId: 'stone' }],
      seededCatalog('stone', 200000 + seed),
    ).struct_opaque_stone!;
  const t0 = tile(0),
    t1 = tile(1);
  for (let i = 2; i < 256; i++) tile(i);
  assert.equal(tile(0).pbr, t0.pbr);
  tile(256);
  assert.equal(tile(0).pbr, t0.pbr);
  assert.notEqual(tile(1).pbr, t1.pbr);
  for (let i = 257; i <= 512; i++) tile(i);
  const failing = seededCatalog('stone', 200513);
  const record = failing.surfaces.find((r) => r.value.tiles.includes('stone'))!;
  assert.equal(record.recipe.schema, 'surface_texture');
  const orig = record.recipe.value.layers;
  Object.defineProperty(record.recipe.value, 'layers', {
    configurable: true,
    get() {
      throw new Error('stone raster failed');
    },
  });
  assert.throws(
    () => buildStructureTileTextures([{ layer: 'opaque', tileId: 'stone' }], failing),
    /stone raster failed/,
  );
  Object.defineProperty(record.recipe.value, 'layers', { value: orig });
  assert.equal(tile(513).pbr, tile(513).pbr);
  assert.equal(
    cachedStructureTile(seededCatalog('stone', 200513), 'stone', 128),
    cachedStructureTile(failing, 'stone', 128),
  );
  assert.notEqual(tile(1).pbr, t1.pbr);
  assert.deepEqual(tile(1), t1);
}

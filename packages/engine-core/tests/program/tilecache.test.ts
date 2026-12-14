import { surfaceIndex } from '../../src/compiler/surface/surfaceLookup';
import { seededCatalog } from '../support/recipes';
import { testSurfaceCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { tileMeanSrgb } from '../../src/compiler/structure/tiles/tileSemantics';
import { cachedStructureTile } from '../../src/compiler/structure/mesh/tile';

import { buildStructureTileTextures } from '../../src/compiler/structure/mesh/atlasLayers';

// One catalog of means fits. Touching the oldest entry protects it on overflow.
{
  const capacity = surfaceIndex(testSurfaceCatalog).size;
  const stone = (seed: number) => tileMeanSrgb('stone', seededCatalog('stone', 300000 + seed));
  const hot = stone(0);
  const cold = stone(1);
  assert.ok(hot && cold);
  assert.notDeepEqual(hot, cold);
  const invariant = tileMeanSrgb('smooth_stone', testSurfaceCatalog);
  assert.ok(invariant);
  for (let seed = 2; seed < capacity - 1; seed++) {
    stone(seed);
    assert.equal(tileMeanSrgb('smooth_stone', seededCatalog('stone', seed)), invariant);
  }
  assert.throws(() => tileMeanSrgb('unlisted_opaline_tile', testSurfaceCatalog), /Unknown surface/);
  assert.equal(stone(0), hot);
  const late = stone(capacity - 1);
  assert.equal(stone(capacity - 1), late);
  assert.equal(stone(0), hot);
  const rebuilt = stone(1);
  assert.notEqual(rebuilt, cold);
  assert.deepEqual(rebuilt, cold);
  for (let seed = capacity; seed < 2 * capacity; seed++) stone(seed);
  assert.notEqual(stone(0), hot);
  assert.deepEqual(stone(0), hot);
}

// A 128px surface retains 33 bytes per pixel across all seven planes.
{
  const surface = (seed: number) =>
    cachedStructureTile(seededCatalog('stone', 100000 + seed), 'stone', 128);
  const capacity = Math.floor((64 * 1024 * 1024) / (128 * 128 * 33));
  const first = surface(0);
  const second = surface(1);
  for (let i = 2; i < capacity; i++) surface(i);
  assert.equal(surface(0), first);
  const late = surface(capacity);
  assert.equal(surface(capacity), late);
  assert.equal(surface(0), first);
  const rebuilt = surface(1);
  assert.notEqual(rebuilt, second);
  assert.deepEqual(rebuilt, second);
}

// Exercise the internal caches without a caller map. Three RGBA planes fill 48 MiB at 256 tiles.
{
  const tile = (seed: number) =>
    buildStructureTileTextures(
      [{ layer: 'opaque', tileId: 'stone' }],
      seededCatalog('stone', 200000 + seed),
    ).struct_opaque_stone!;
  const first = tile(0);
  const second = tile(1);
  for (let i = 2; i < 256; i++) tile(i);
  assert.equal(tile(0).pbr, first.pbr);
  tile(256);
  assert.equal(tile(0).pbr, first.pbr);
  assert.notEqual(tile(1).pbr, second.pbr);
  for (let i = 257; i <= 512; i++) tile(i);

  const failing = seededCatalog('stone', 200513);
  const record = failing.surfaces.find((r) => r.value.tiles.includes('stone'))!;
  assert.equal(record.recipe.schema, 'surface_texture');
  const original = record.recipe.value.layers;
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
  Object.defineProperty(record.recipe.value, 'layers', { value: original });
  const late = tile(513);
  assert.equal(tile(513).pbr, late.pbr);
  const surface = cachedStructureTile(failing, 'stone', 128);
  assert.equal(cachedStructureTile(seededCatalog('stone', 200513), 'stone', 128), surface);
  const rebuilt = tile(1);
  assert.notEqual(rebuilt.pbr, second.pbr);
  assert.deepEqual(rebuilt, second);
}
console.log('structure tile cache tests ok');

import assert from 'node:assert/strict';
import { knownTileIds, tileMeanSrgb } from '../../src/compiler/structure/tiles/tileSemantics';
import { cachedProceduralStructureTile } from '../../src/textures/procedural/structure';
import { mock } from 'node:test';
import { buildStructureTileTextures } from '../../src/compiler/structure/mesh/atlas';
import { STRUCTURE_TILE_SPECS } from '../../src/textures/procedural/structureSpecs';

// One catalog of means fits. Touching the oldest entry protects it on overflow.
{
  const capacity = knownTileIds().length;
  const stone = (seed: number) => tileMeanSrgb('stone', 300000 + seed);
  const hot = stone(0);
  const cold = stone(1);
  assert.ok(hot && cold);
  assert.notDeepEqual(hot, cold);
  const invariant = tileMeanSrgb('smooth_stone', 0);
  assert.ok(invariant);
  for (let seed = 2; seed < capacity - 1; seed++) {
    stone(seed);
    assert.equal(tileMeanSrgb('smooth_stone', seed), invariant);
  }
  assert.throws(() => tileMeanSrgb('unlisted_opaline_tile', 0), /no semantics entry/);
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
  const surface = (seed: number) => cachedProceduralStructureTile('stone', 128, 100000 + seed);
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
    buildStructureTileTextures([{ layer: 'opaque', tileId: 'stone' }], 2, 200000 + seed)
      .struct_opaque_stone!;
  const first = tile(0);
  const second = tile(1);
  for (let i = 2; i < 256; i++) tile(i);
  assert.equal(tile(0).pbr, first.pbr);
  tile(256);
  assert.equal(tile(0).pbr, first.pbr);
  assert.notEqual(tile(1).pbr, second.pbr);
  for (let i = 257; i <= 512; i++) tile(i);

  const raster = mock.method(STRUCTURE_TILE_SPECS.stone!, 'sample');
  try {
    raster.mock.mockImplementationOnce(() => {
      throw new Error('stone raster failed');
    });
    assert.throws(() => tile(513), /stone raster failed/);
    raster.mock.resetCalls();
    const late = tile(513);
    assert.equal(raster.mock.callCount(), 128 * 128);
    assert.equal(tile(513).pbr, late.pbr);
    const surface = cachedProceduralStructureTile('stone', 128, 200513);
    assert.equal(cachedProceduralStructureTile('stone', 128, 200513), surface);
    assert.equal(raster.mock.callCount(), 128 * 128);
    const rebuilt = tile(1);
    assert.equal(raster.mock.callCount(), 2 * 128 * 128);
    assert.notEqual(rebuilt.pbr, second.pbr);
    assert.deepEqual(rebuilt, second);
  } finally {
    raster.mock.restore();
  }
}

console.log('structure tile cache tests ok');

import assert from 'node:assert/strict';
import { testStructureCatalog } from '../support/look';

import { createRecordScope } from '../../src/project/stdlib/records';
import {
  blockProperties,
  readPaletteState,
  reflectState,
  turnState,
} from '../../src/project/structure/block';
import { javaBlockState } from '../../src/export/minecraft/block';

import { exportStructureNbt } from '../../src/export/minecraft/nbtExport';
import { compileStructureUnits, parseStructureSource, buildStructureGlbBytes } from '../../src';

const { blocks } = testStructureCatalog;
assert.equal(blocks.size, 169);
for (const id of blocks.keys())
  assert.match(javaBlockState(blocks, { block: id }).name, /^minecraft:/u);
const source =
  'ashfox 1 module details { export design plaque : block { form = boxes; surface = stone; boxes = [{ from = (1,2,3); to = (11,12,13); }]; } }';
const scope = createRecordScope(['details.ashfox'], () => source);
const plaque = scope.records.get('block', { id: 'plaque', file: 'details.ashfox' });
assert.deepEqual(plaque.value.boxes[0]?.from, [1, 2, 3]);
assert.throws(
  () => javaBlockState(new Map([[plaque.id, plaque]]), { block: plaque.id }),
  /plaque.*minecraft/,
);
assert.throws(
  () => createRecordScope(['bad.ashfox'], () => source.replace('boxes;', 'statue;')),
  /statue/,
);

const file = 'sample.ashfox';
const structure = `ashfox 1 structure sample {
 size = (2b,2b,2b);
 palette { base = "minecraft:plaque"; }
 set { at = (0b,0b,0b); block = base; }
}`;
const unbound = new Map(blocks);
unbound.set(plaque.id, plaque);
const built = compileStructureUnits(
  { ...testStructureCatalog, blocks: unbound },
  file,
  new Map([[file, parseStructureSource(structure, file)]]),
  {},
  () => file,
);
assert.equal(built.grid.states[1]?.block, 'plaque');
assert.equal(built.grid.states[1]?.descriptor.shape, 'boxes');
assert.equal(built.bakedMesh.rawFaceCount, 6);
assert.ok(buildStructureGlbBytes(built, { includeLods: true }).length > 0);
assert.throws(() => exportStructureNbt(built), /plaque.*minecraft/);

const wall = readPaletteState('minecraft:wall[north=low,east=tall,south=none,west=false]');
assert.deepEqual(blockProperties(turnState(wall, 90)), {
  east: 'low',
  south: 'tall',
  west: 'none',
  north: 'false',
});
const corner = readPaletteState('minecraft:oak_stairs[facing=east,half=top,shape=outer_left]');
assert.equal(reflectState(corner, 'x').variant, 'outer_right');
assert.equal(reflectState(corner, 'x').facing, 'west');
for (const state of [
  corner,
  wall,
  readPaletteState('minecraft:oak_log[axis=x]'),
  readPaletteState('minecraft:oak_door[hinge=left,open=false]'),
]) {
  for (const axis of ['x', 'z'] as const)
    assert.deepEqual(reflectState(reflectState(state, axis), axis), state);
  assert.deepEqual(turnState(turnState(state, 90), 270), state);
}

import { worldWith, regionAt } from './placementworld';
import { stampWorldArchBlocks } from '../../src/export/targets/gltf/world/worldArchBlocks';
import { buildWorldChunkArtifact } from '../../src/export/targets/gltf/world/worldGltf';
const world = worldWith({
  id: built.id,
  grid: built.grid,
  size: built.grid.size,
  emissiveAliases: {},
});
const placement = world.settlements[0]!.placements[0]!;
const { volume, cx, cz } = regionAt(world, placement.position);
stampWorldArchBlocks(volume, world);
const placed = volume.subVoxels.find((v) => v.kind === 'boxes');
assert.deepEqual(placed?.boxes, plaque.value.boxes);
assert.ok(buildWorldChunkArtifact(world, cx, cz).glbBytes.byteLength > 0);

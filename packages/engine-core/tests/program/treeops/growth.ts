import assert from 'node:assert/strict';
import { parseStructureSource, compileStructureUnits } from '../../../src';
import { compileWorldTreeVariant } from '../../../src/compiler/world/treeVariant';
import { leafBindings } from '../../../src/compiler/surface/surfaceLookup';
import { testStructureCatalog, testSurfaces } from '../../support/look';
const leafBlocks = leafBindings(testSurfaces);

const grow = (seed: number, height: number) => {
  const file = 'terrace.ashfox';
  const src = `ashfox 1
 structure terrace {
 traits { tags = [tree]; } seed = ${seed}; size = (19b, 23b, 19b); origin_y = -2;
 palette {wood = "minecraft:willow_log"; foliage = "minecraft:birch_leaves";}
 limb { from = (9b, -2b, 9b); to = (9b, 2b, 9b); radius = 1; block = wood; }
 limb { from = (9b, 1b, 9b); to = (6b, 0b, 9b); radius = 0; block = wood; }
 limb { from = (9b, 2b, 9b); to = (10b, ${height}b, 9b); radius = 1; end_radius = 0; block = wood; }
 limb { from = (10b, ${height}b, 9b); to = (14b, ${height + 2}b, 9b); radius = 0; block = wood; }
 limb { from = (14b, ${height + 2}b, 9b); to = (14b, ${height + 3}b, 12b); radius = 0; block = wood; }
 canopy { center = (10b, ${height + 2}b, 9b); radii = (5, 3, 5); density = 79; hollow = 48; block = foliage; }
 canopy { center = (14b, ${height + 3}b, 12b); radii = (3, 2, 3); density = 84; hollow = 35; block = foliage; }
 }`;
  const p = compileStructureUnits(
    testStructureCatalog,
    file,
    new Map([[file, parseStructureSource(src, file)]]),
    {},
    (_, s) => s,
  );
  assert.ok(p.audit.passed, JSON.stringify(p.audit.hardGates));
  return compileWorldTreeVariant('terrace', p.grid, leafBlocks);
};

for (const height of [8, 13]) {
  const tree = grow(37, height);
  assert.deepEqual(tree, grow(37, height));
  assert.notDeepEqual(tree.cells, grow(91, height).cells);
  assert.ok(tree.rootFootprint.length >= 20);
  assert.equal(tree.bounds?.[1], -2);
  assert.ok(tree.canopyClearanceM !== null && tree.canopyClearanceM >= height - 1);
  const bark = new Set<string>(),
    leaves = new Set<string>();
  for (let i = 0; i < tree.cells.length; i += 4) {
    const p = tree.cells.slice(i, i + 3);
    (leafBlocks.has(tree.palette[tree.cells[i + 3]!]!) ? leaves : bark).add(p.join(','));
  }
  assert.ok(tree.grain.includes(0) && tree.grain.includes(1) && tree.grain.includes(2));
  const section = (y: number) => [...bark].filter((key) => Number(key.split(',')[1]) === y).length;
  assert.ok(section(0) > section(height - 1));
  assert.ok(bark.has('-3,0,0') && bark.has(`5,${height + 3},3`));
  const queue = [[0, -2, 0]];
  for (const p of queue) {
    if (!bark.delete(p.join(','))) continue;
    for (const k of [0, 1, 2])
      for (const sign of [-1, 1]) {
        const q = p.slice();
        q[k] = q[k]! + sign;
        queue.push(q);
      }
  }
  assert.equal(bark.size, 0, 'every fork connects by faces to the buried trunk');
  const holes = [...leaves].filter((key) => {
    const [x, y, z] = key.split(',').map(Number);
    return !leaves.has(`${x! + 1},${y},${z}`) && leaves.has(`${x! + 2},${y},${z}`);
  });
  assert.ok(holes.length > 3, 'openings separate overlapping clusters');
}

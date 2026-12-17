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
 palette {wood = willow_log; foliage = birch_leaves;}
 limb { from = (9b, -2b, 9b); to = (9b, 2b, 9b); radius = 0.56; end_radius = 0.44; block = wood; }
 limb { from = (9b, 1b, 9b); to = (6b, 0b, 9b); radius = 0.24; end_radius = 0.09; block = wood; }
 limb { from = (9b, 2b, 9b); to = (10b, ${height}b, 9b); radius = 0.44; end_radius = 0.2; block = wood; }
 limb { from = (10b, ${height}b, 9b); to = (14b, ${height + 2}b, 9b); radius = 0.18; end_radius = 0.08; block = wood; }
 limb { from = (14b, ${height + 2}b, 9b); to = (14b, ${height + 3}b, 12b); radius = 0.08; end_radius = 0.035; block = wood; }
 canopy { at = (10b, ${height + 2}b, 9b); radii = (4.5, 2.8, 4.5); density = 79; hollow = 48; block = foliage; }
 canopy { at = (14b, ${height + 3}b, 12b); radii = (2.8, 2, 2.8); density = 84; hollow = 35; block = foliage; }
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
  assert.equal(tree.cells.length, 0, 'hierarchy tree emits zero live voxel cells');
  const h = tree.hierarchy!;
  assert.ok(h, 'compiled world tree variant carries TreeHierarchy');
  assert.notDeepEqual(h.lobes, grow(91, height).hierarchy!.lobes, 'seed drives lobe orientation');
  assert.ok(tree.rootFootprint.length >= 2);
  assert.ok((tree.bounds?.[1] ?? 0) <= -2);
  assert.ok(tree.canopyClearanceM !== null && tree.canopyClearanceM >= height - 2);
  const trunks = h.limbs.filter((l) => l.kind === 'trunk');
  assert.ok(trunks.length >= 1, 'has trunk');
  const baseR = trunks[0]!.samples[0]!.radius;
  const topR = trunks[trunks.length - 1]!.samples.at(-1)!.radius;
  assert.ok(baseR > topR, `trunk tapers (${baseR} > ${topR})`);
  assert.ok(
    h.limbs.some((l) => l.samples.at(-1)!.radius < 0.1),
    'includes fine sub-metre twigs',
  );
  assert.ok(
    h.limbs.every((l) => l.kind === 'trunk' || (l.parentId !== null && l.parentId >= 0)),
    'every non-trunk limb attaches to a parent limb',
  );
  assert.ok(
    h.lobes.every((l) => l.parentLimbId !== undefined),
    'every crown lobe attaches to a branch',
  );
}

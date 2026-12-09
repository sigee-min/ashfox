import assert from 'node:assert/strict';
import { TREE_BARK_BLOCKS } from '../../src/compiler/structure/tiles/treeBlocks';
import {
  TREE_SPECIES_IDS,
  TREE_SPECIES_META,
  type TreeSpeciesId,
} from '../../src/compiler/world/treeCatalog';
import { WORLD_BIOME_IDS } from '../../src/project/world/contract';
import { LEAF_SPECIES_IDS } from '../../src/textures/procedural/leafBlockAtlas';

const barkBlocks = new Set(TREE_BARK_BLOCKS.map((b) => b.name));

assert.equal(TREE_SPECIES_IDS.length, 10);
assert.deepEqual(Object.keys(TREE_SPECIES_META), [...TREE_SPECIES_IDS], 'sealed id order');
assert.ok(Object.isFrozen(TREE_SPECIES_META));

for (const id of TREE_SPECIES_IDS) {
  const meta = TREE_SPECIES_META[id];
  assert.ok(Object.isFrozen(meta), `${id} is sealed`);
  assert.equal(meta.speciesId, id);
  assert.equal(meta.structureRef, `trees/${id}`);
  assert.ok(meta.variants.length >= 2, `${id} declares growth/season variants`);
  assert.equal(new Set(meta.variants).size, meta.variants.length, `${id} variants are unique`);
  assert.ok(meta.minHeightM > 0 && meta.minHeightM < meta.maxHeightM, `${id} height bounds`);
  assert.ok(meta.maxHeightM <= 60, `${id} stays within real-world tree heights`);
  assert.ok(meta.trunkRadiusM > 0 && meta.trunkRadiusM < meta.crownRadiusM, `${id} trunk < crown`);
  assert.ok(meta.minClearanceM >= 0 && meta.minClearanceM < meta.minHeightM, `${id} clearance`);
  assert.ok(barkBlocks.has(meta.barkBlock), `${id} bark block is in the structure catalog`);
  if (meta.defaultLeafSpecies === null) {
    assert.equal(meta.barkBlock, 'minecraft:deadwood_log', 'only deadwood snags are leafless');
  } else {
    assert.ok(LEAF_SPECIES_IDS.includes(meta.defaultLeafSpecies), `${id} leaf tile`);
  }
  const weights = Object.entries(meta.biomeWeights);
  assert.ok(weights.length > 0, `${id} has biome defaults`);
  for (const [biome, weight] of weights) {
    assert.ok((WORLD_BIOME_IDS as readonly string[]).includes(biome), `${id} biome ${biome}`);
    assert.ok(weight! > 0 && weight! <= 1, `${id} ${biome} weight in (0, 1]`);
  }
}

const meta = (id: TreeSpeciesId) => TREE_SPECIES_META[id];
assert.ok(meta('urban_street_tree').minClearanceM >= 3, 'street trees clear pedestrians/vehicles');
assert.ok(meta('norway_spruce').maxHeightM > meta('silver_birch').maxHeightM);
assert.ok(meta('english_oak').crownRadiusM > meta('scots_pine').crownRadiusM);
assert.ok(
  meta('scots_pine').minClearanceM > meta('norway_spruce').minClearanceM,
  'pine crown is high',
);
assert.equal(meta('weeping_willow').defaultLeafSpecies, 'willow');

console.log('treecatalog: TreeSpeciesMeta SSOT bounds and invariants verified');

import assert from 'node:assert/strict';
import { TREE_SPECIES_IDS, TREE_SPECIES_META } from '../../src/compiler/world/treeCatalog';
import {
  ARCH_SURFACE_ROLES,
  STRUCTURE_TO_ATLAS_TILE,
  synthesizeArchTileSurface,
} from '../../src/export/targets/gltf/world/worldArchTiles';
import {
  ATLAS_SLOT_COUNT,
  propRoleSlotIndex,
  resolveAnyTileLayer,
  TERRAIN_ATLAS_SPEC,
} from '../../src/export/targets/gltf/world/worldAtlas';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import { TREE_LEAF_BLOCKS } from '../../src/compiler/structure/tiles/treeBlocks';
import { buildChunkMediaArrays } from '../../src/export/targets/gltf/world/worldLeafTex';

const NEW_BARK = [
  'arch_pine_bark',
  'arch_willow_bark',
  'arch_cherry_bark',
  'arch_deadwood_bark',
] as const;

// 1. Species bark roles live in the unified terrain array: no extra image, texture or draw call.
for (const role of NEW_BARK) assert.ok(ARCH_SURFACE_ROLES.includes(role), `${role} registered`);
assert.ok(ATLAS_SLOT_COUNT < 127, 'slot fits the greedy face key and the Uint8 chunk layer');
assert.ok(TERRAIN_ATLAS_SPEC.cols * TERRAIN_ATLAS_SPEC.rows >= ATLAS_SLOT_COUNT);
assert.deepEqual(
  buildChunkMediaArrays(null).images.map((img) => img.name),
  ['terrain_base', 'terrain_mr', 'terrain_normal', 'terrain_ao_lut', 'flora_base', 'leaf_base'],
  'chunk media set is unchanged by the bark roles',
);

// 2. Each bark tile is an opaque, varied, mutually distinct periodic surface.
const means = NEW_BARK.map((role) => {
  const surf = synthesizeArchTileSurface(role, 32);
  const sums = [0, 0, 0];
  for (let i = 0; i < surf.rgba.length; i += 4) {
    assert.equal(surf.rgba[i + 3], 255, `${role} opaque`);
    for (let c = 0; c < 3; c += 1) sums[c]! += surf.rgba[i + c]!;
  }
  const n = surf.rgba.length / 4;
  assert.deepEqual(synthesizeArchTileSurface(role, 32).rgba, surf.rgba, `${role} deterministic`);
  return sums.map((s) => s / n);
});
for (let a = 0; a < means.length; a += 1) {
  for (let b = a + 1; b < means.length; b += 1) {
    const dist = Math.hypot(...means[a]!.map((v, c) => v - means[b]![c]!));
    assert.ok(dist > 12, `${NEW_BARK[a]} vs ${NEW_BARK[b]} mean colour distance ${dist}`);
  }
}
assert.ok(means[3]![0]! > means[0]![0]! && means[3]![2]! > means[0]![2]!, 'deadwood is bleached');
for (const side of [
  'pine_bark_side',
  'willow_bark_side',
  'cherry_bark_side',
  'deadwood_bark_side',
]) {
  assert.ok(NEW_BARK.includes(STRUCTURE_TO_ATLAS_TILE[side] as (typeof NEW_BARK)[number]));
}

// 3. Every TreeSpeciesMeta bark layer is a real terrain array role.
for (const id of TREE_SPECIES_IDS) {
  assert.ok(ARCH_SURFACE_ROLES.includes(TREE_SPECIES_META[id].barkLayer), `${id} bark layer`);
}

// 4. World structure placement keeps every species leaf (incl. existing oak/spruce placements)
// on the foliage layer instead of falling through to the stone-brick architecture slot.
const foliageLayer = propRoleSlotIndex('prop_leaf_broad');
assert.equal(resolveAnyTileLayer('leaves'), foliageLayer);
for (const name of [
  'minecraft:oak_leaves[persistent=true]',
  'minecraft:spruce_leaves',
  ...TREE_LEAF_BLOCKS.map((b) => b.name),
]) {
  const desc = describeBlockState(name);
  const layer = resolveAnyTileLayer(desc.side || desc.front || desc.top || 'stone_bricks');
  assert.equal(layer, foliageLayer, `${name} stamps as foliage`);
  assert.notEqual(layer, resolveAnyTileLayer('arch_stone_brick'), `${name} is not stone brick`);
}

console.log('barkroles: 4 species bark tiles packed into terrain_base with 0 extra draw calls');

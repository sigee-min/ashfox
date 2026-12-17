import { speciesIds, speciesProfiles } from '../support/fixtures';
import { cell } from '../support/blocks';
import { testArchTiles, testLayer, testSlotCount, testSpec, testRecord } from '../support/atlas';
import { testTile } from '../support/atlas';
import assert from 'node:assert/strict';

import { compileStructureUnits, parseStructureSource } from '../../src';
import { tileForFace } from '../../src/compiler/structure/mesh/faceTexture';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import { testStructureCatalog } from '../support/look';
import { leafBlocks as TREE_LEAF_BLOCKS } from '../support/blocks';
import { buildChunkMediaArrays } from '../../src/export/targets/gltf/world/worldLeafTex';

const LIVING_BARK = [
  'arch_oak_log',
  'arch_birch_log',
  'arch_spruce_bark',
  'arch_dark_oak_log',
  'arch_palm_log',
  'arch_pine_bark',
  'arch_willow_bark',
  'arch_cherry_bark',
  'arch_deadwood_bark',
] as const;

const DISTINCT_BARK = [
  'arch_pine_bark',
  'arch_willow_bark',
  'arch_cherry_bark',
  'arch_deadwood_bark',
  'arch_spruce_bark',
] as const;

// 1. Living bark roles live in the unified terrain array with bark=true, architecture=false,
// relief_pattern=none (not planks), and 0 extra image/texture/draw call.
for (const role of LIVING_BARK) {
  const rec = testRecord(role);
  assert.equal(rec.value.bark, true, `${role} marked as living bark`);
  assert.equal(rec.value.flags.architecture, false, `${role} is not architectural`);
  assert.equal(rec.value.relief_pattern, 'none', `${role} does not use plank relief`);
}
assert.ok(
  testArchTiles.includes('arch_timber_frame'),
  'sawn arch_timber_frame remains architectural',
);
assert.equal(speciesProfiles.norway_spruce!.barkLayer, 'arch_spruce_bark');
assert.ok(testSlotCount <= 255, 'slot fits the greedy face key and the Uint8 chunk layer');
assert.ok(testSpec.cols * testSpec.rows >= testSlotCount);
assert.deepEqual(
  buildChunkMediaArrays(null).images.map((img) => img.name),
  ['terrain_base', 'terrain_mr', 'terrain_normal', 'terrain_ao_lut', 'flora_base'],
  'chunk media set is unchanged by the bark roles',
);

// 2. Each bark tile is an opaque, varied, mutually distinct periodic surface.
const means = DISTINCT_BARK.map((role) => {
  const surf = testTile(role, 32);
  const sums = [0, 0, 0];
  for (let i = 0; i < surf.rgba.length; i += 4) {
    assert.equal(surf.rgba[i + 3], 255, `${role} opaque`);
    for (let c = 0; c < 3; c += 1) sums[c]! += surf.rgba[i + c]!;
  }
  const n = surf.rgba.length / 4;
  assert.deepEqual(testTile(role, 32).rgba, surf.rgba, `${role} deterministic`);
  return sums.map((s) => s / n);
});
for (let a = 0; a < means.length; a += 1) {
  for (let b = a + 1; b < means.length; b += 1) {
    const dist = Math.hypot(...means[a]!.map((v, c) => v - means[b]![c]!));
    assert.ok(dist > 12, `${DISTINCT_BARK[a]} vs ${DISTINCT_BARK[b]} mean colour distance ${dist}`);
  }
}
assert.ok(means[3]![0]! > means[0]![0]! && means[3]![2]! > means[0]![2]!, 'deadwood is bleached');
for (const side of [
  'pine_bark_side',
  'willow_bark_side',
  'cherry_bark_side',
  'deadwood_bark_side',
  'spruce_log_side',
]) {
  assert.ok(
    DISTINCT_BARK.some((bark) => testLayer(side) === testLayer(bark)),
    `${side} bound to bark`,
  );
}

// 2b. Silver birch exhibits horizontal lenticels (vertical variation > horizontal variation)
// across a bright papery white base with dark lenticel marks.
{
  const birch = testTile('arch_birch_log', 64);
  let horizDiff = 0;
  let vertDiff = 0;
  let darkPx = 0;
  let brightPx = 0;
  const lum = (x: number, y: number) => {
    const o = (y * 64 + x) * 4;
    return 0.299 * birch.rgba[o]! + 0.587 * birch.rgba[o + 1]! + 0.114 * birch.rgba[o + 2]!;
  };
  for (let y = 0; y < 64; y += 1) {
    for (let x = 0; x < 64; x += 1) {
      const l = lum(x, y);
      if (l < 95) darkPx += 1;
      if (l > 195) brightPx += 1;
      horizDiff += Math.abs(l - lum((x + 1) % 64, y));
      vertDiff += Math.abs(l - lum(x, (y + 1) % 64));
    }
  }
  assert.ok(
    vertDiff > horizDiff * 1.4,
    `birch lenticels horizontal: vert=${vertDiff} > horiz=${horizDiff}`,
  );
  assert.ok(
    darkPx > 80 && brightPx > 1800,
    `birch papery white (${brightPx}) with dark lenticels (${darkPx})`,
  );
}

// 3. Every TreeSpeciesMeta bark layer is a real non-architectural living bark role.
for (const id of speciesIds) {
  const barkLayer = speciesProfiles[id]!.barkLayer;
  const rec = testRecord(barkLayer);
  assert.equal(rec.value.bark, true, `${id} bark layer ${barkLayer} is living bark`);
  assert.equal(
    rec.value.flags.architecture,
    false,
    `${id} bark layer ${barkLayer} is not architectural`,
  );
}

// 3b. Building log blocks retain cut-ring top/bottom end caps, while living tree structures
// (auditProfile === 'tree') wrap continuous bark over branch tips and joints with zero *_log_top.
for (const log of [
  'minecraft:oak_log',
  'minecraft:spruce_log',
  'minecraft:dark_oak_log',
  'minecraft:birch_log',
  'minecraft:stripped_oak_log',
  'minecraft:stripped_spruce_log',
]) {
  const desc = describeBlockState(cell(log));
  assert.notEqual(desc.top, desc.side, `${log} retains cut-ring top cap for buildings`);
  assert.notEqual(desc.bottom, desc.side, `${log} retains cut-ring bottom cap for buildings`);
}
{
  const compileSrc = (source: string) =>
    compileStructureUnits(
      testStructureCatalog,
      'bark_probe.ashfox',
      new Map([['bark_probe.ashfox', parseStructureSource(source, 'bark_probe.ashfox')]]),
      {},
      (_o, s) => s,
    );
  const treeProd = compileSrc(`ashfox 1
structure live_tree_probe {
  traits { tags = [tree]; }
  size = (5b, 5b, 5b);
  palette {
    oak = oak_log;
    spruce = spruce_log;
    birch = birch_log;
    leaf = oak_leaves;
  }
  limb { from = (2b, 0b, 2b); to = (2b, 3b, 2b); radius = 0.34; end_radius = 0.22; block = oak; }
  limb { from = (2b, 2b, 2b); to = (4b, 2b, 2b); radius = 0.18; end_radius = 0.10; block = spruce; }
  limb { from = (2b, 2b, 2b); to = (0b, 2b, 2b); radius = 0.18; end_radius = 0.10; block = birch; }
  set { at = (2b, 4b, 2b); block = leaf; }
}`);
  for (const log of [
    'minecraft:oak_log',
    'minecraft:spruce_log',
    'minecraft:dark_oak_log',
    'minecraft:birch_log',
    'palm_log',
    'pine_log',
    'willow_log',
    'cherry_log',
    'deadwood_log',
  ]) {
    const desc = describeBlockState(cell(log));
    for (const axis of ['x', 'y', 'z'] as const) {
      for (const dir of ['up', 'down', 'north', 'south', 'east', 'west'] as const) {
        assert.equal(
          tileForFace(desc, dir, { facing: 'north', axis }, true),
          desc.side,
          `${log} (${axis}/${dir}) wraps continuous bark in living trees`,
        );
      }
    }
  }
  const treeOpaque = treeProd.bakedMesh.textures.struct_atlas_opaque?.surfaceTiles ?? [];
  assert.equal(treeOpaque.length, 3, 'live tree opaque atlas carries 3 bark side tiles only');
  assert.equal(
    treeOpaque.some((t) => t.layer.architecture),
    false,
    'live tree wraps continuous bark without architectural *_log_top end caps',
  );

  const bldgProd = compileSrc(`ashfox 1
structure timber_beam_probe {
  size = (3b, 3b, 3b);
  palette { post = spruce_log(axis = y); beam = oak_log(axis = x); }
  set { at = (0b, 0b, 0b); block = post; }
  set { at = (2b, 0b, 0b); block = beam; }
}`);
  const bldgOpaque = bldgProd.bakedMesh.textures.struct_atlas_opaque?.surfaceTiles ?? [];
  assert.equal(bldgOpaque.length, 4, 'building logs keep both side and cut-ring top tiles');
  assert.equal(
    bldgOpaque.filter((t) => t.layer.architecture).length,
    2,
    'building post and beam retain architectural spruce_log_top and oak_log_top end caps',
  );
}

// 4. World structure placement keeps every species leaf (incl. existing oak/spruce placements)
// on the foliage layer instead of falling through to the stone-brick architecture slot.
const foliageLayer = testLayer('prop_leaf_broad');
assert.notEqual(testLayer('leaves'), foliageLayer);
for (const name of [
  'minecraft:oak_leaves[persistent=true]',
  'minecraft:spruce_leaves',
  ...TREE_LEAF_BLOCKS.map((b) => b.name),
]) {
  const desc = describeBlockState(cell(name));
  const layer = testLayer(desc.side || desc.front || desc.top || 'stone_bricks');
  assert.equal(testRecord(desc.side).value.flags.foliage, true, `${name} stamps as foliage`);
  assert.notEqual(layer, testLayer('arch_stone_brick'), `${name} is not stone brick`);
}

console.log(
  'barkroles: living bark roles, birch lenticels, spruce bark, and continuous branch tips verified',
);

assert.throws(
  () => testLayer('grass_topp'),
  /Unknown surface grass_topp.*Did you mean "grass_top"/,
);
assert.throws(() => testLayer('constructor'), /Unknown surface constructor/);

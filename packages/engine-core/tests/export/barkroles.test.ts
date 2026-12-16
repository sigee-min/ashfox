import { speciesIds, speciesProfiles } from '../support/fixtures';
import { cell } from '../support/blocks';
import { testArchTiles, testLayer, testSlotCount, testSpec, testRecord } from '../support/atlas';
import { testTile } from '../support/atlas';
import assert from 'node:assert/strict';

import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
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

// 3b. Live tree log blocks wrap continuous bark over branch tips/joints (no cut-ring end caps),
// while stripped sawn building logs retain cut-ring top/bottom caps.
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
  assert.equal(desc.top, desc.side, `${log} top wraps continuous live bark`);
  assert.equal(desc.bottom, desc.side, `${log} bottom wraps continuous live bark`);
}
for (const sawn of ['minecraft:stripped_oak_log', 'minecraft:stripped_spruce_log']) {
  const desc = describeBlockState(cell(sawn));
  assert.notEqual(desc.top, desc.side, `${sawn} retains cut-ring top cap for buildings`);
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

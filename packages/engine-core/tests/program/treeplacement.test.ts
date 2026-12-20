'use strict';
import assert from 'node:assert/strict';
import {
  maxDerivedTreeRadius,
  resolveTreeVariantForPlacement,
} from '../../src/compiler/world/treeHeight';
import { resolveTreeStamp } from '../../src/compiler/world/treeStamp';
import { treeChunkMarginM } from '../../src/compiler/world/worldTreePlan';
import type { WorldTreeVariant } from '../../src/compiler/world/treeVariant';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { prepareDirectoryWorld } from '../support/directoryworld';
import { loadStdLibsCached } from '../support/stdlibs';
import { testTreePackage } from '../support/trees';

const trunk12: WorldTreeVariant = {
  design: 'trunk',
  palette: ['oak_log'],
  grain: [1],
  cells: Array.from({ length: 12 }, (_, y) => [0, y, 0, 0]).flat(),
  trunk: [0, 0, 11],
  rootFootprint: [0, 0],
  heightM: 12,
  maxRadius: 0,
  canopyClearanceM: null,
  bounds: [0, 0, 0, 0, 11, 0],
};
const topM = (v: WorldTreeVariant, yEmbed: -1 | 0) => v.bounds![4] + 1 + yEmbed;

const cases: ReadonlyArray<readonly [string, number, number, -1 | 0, number | RegExp]> = [
  ['range-0', 8, 10, 0, 10],
  ['range-embed', 8, 10, -1, 10],
  ['frac-0', 12.1, 13.1, 0, 13],
  ['frac-embed', 12.1, 13.1, -1, 13],
  ['small-0', 0.1, 1.0, 0, 1],
  ['small-embed', 0.1, 1.0, -1, 1],
  ['empty-mid-0', 12.1, 12.9, 0, /sp\.trunk.*12\.1.*12\.9/],
  ['empty-mid-embed', 12.1, 12.9, -1, /sp\.trunk.*12\.1.*12\.9/],
  ['empty-low-0', 0.1, 0.8, 0, /sp\.trunk.*0\.1.*0\.8/],
  ['empty-low-embed', 0.1, 0.8, -1, /sp\.trunk.*0\.1.*0\.8/],
];
for (const [label, minHeightM, maxHeightM, yEmbed, expected] of cases) {
  const bounds = { speciesId: 'sp', minHeightM, maxHeightM, maxSpreadM: 4 };
  if (expected instanceof RegExp) {
    assert.throws(() => resolveTreeVariantForPlacement(trunk12, bounds, yEmbed), expected, label);
    continue;
  }
  const direct = resolveTreeVariantForPlacement(trunk12, bounds, yEmbed);
  const pre = resolveTreeVariantForPlacement(trunk12, bounds, 0);
  const fromPre = resolveTreeVariantForPlacement(pre, bounds, yEmbed);
  const repeat = resolveTreeVariantForPlacement(direct, bounds, yEmbed);
  assert.equal(topM(direct, yEmbed), expected, `${label}: direct`);
  assert.equal(topM(fromPre, yEmbed), expected, `${label}: pre-derived`);
  assert.equal(topM(repeat, yEmbed), expected, `${label}: repeated`);
  assert.equal(fromPre, direct, `${label}: canonical cache`);
  assert.equal(repeat, direct, `${label}: repeat cache`);
  assert.equal(
    maxDerivedTreeRadius(bounds, [pre]),
    maxDerivedTreeRadius(bounds, [trunk12]),
    `${label}: margin`,
  );
}

const files = new Map(
  [...loadStdLibsCached()].map(([spec, source]) => {
    const p = virtualLibraryLogicalPath(spec);
    return [p, { path: p, source }] as const;
  }),
);
for (const f of testTreePackage(['english_oak']).files) files.set(f.path, f);
files.set('assets/module/h.ashfox', {
  path: 'assets/module/h.ashfox',
  source:
    'ashfox 1 module h { import "std/world/tree/species" as sp; export design oak : tree_override { species = sp.english_oak; height = (14, 15); } }',
});
files.set('assets/worlds/embed.ashfox', {
  path: 'assets/worlds/embed.ashfox',
  source:
    'ashfox 1 world embed { import "../structures/trees/english_oak.ashfox" as english_oak; import "../module/h.ashfox" as h; terrain { size = 64u; chunk_size = 64u; seed = 7; sea_level = -20; hydrology { rivers = 0; lakes = false; } } region core { landform = continent; at = (0, 0); radius = 60; elevation = 12; climate = temperate; blend = 0; } poi tree { asset = english_oak; at = (0.5, 0.5); } }',
});
const { world } = prepareDirectoryWorld(files, 'assets/worlds/embed.ashfox', []);
const embedded = Array.from({ length: 64 }, (_, i) =>
  resolveTreeStamp(world, 'english_oak', i, 0, 'mature'),
).find((r) => r.kind === 'ok' && r.plan.yEmbed === -1);
assert.ok(embedded && embedded.kind === 'ok', 'expected embedded forest oak placement');
assert.equal(topM(embedded.plan.variant, -1), 15);
assert.equal(embedded.plan.variant.heightM, embedded.plan.variant.bounds![4] + 1);
assert.ok(
  embedded.plan.variant.canopyClearanceM! - 1 >= world.growth.species.english_oak!.minClearanceM,
);
assert.ok(treeChunkMarginM(world) >= embedded.plan.variant.maxRadius + 2);
console.log('treeplacement: canonical height, impossible intervals, and embedded margin ok');

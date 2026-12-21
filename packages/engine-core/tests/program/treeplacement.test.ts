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
const crown6: WorldTreeVariant = {
  design: 'crown6',
  palette: ['oak_log', 'oak_leaves'],
  grain: [1, -1],
  cells: [
    ...Array.from({ length: 5 }, (_, y) => [0, y, 0, 0]),
    ...[-1, 0, 1].map((x) => [x, 5, 0, 1]),
    ...[-1, 1].map((z) => [0, 5, z, 1]),
  ].flat(),
  trunk: [0, 0, 4],
  rootFootprint: [0, 0],
  heightM: 6,
  maxRadius: 1,
  canopyClearanceM: 5,
  bounds: [-1, 0, -1, 1, 5, 1],
};
const isConnected = (v: WorldTreeVariant): boolean => {
  const keys = new Set<string>();
  const q: [number, number, number][] = [];
  const seen = new Set<string>();
  for (let i = 0; i < v.cells.length; i += 4) {
    const [x, y, z] = [v.cells[i]!, v.cells[i + 1]!, v.cells[i + 2]!];
    const k = `${x},${y},${z}`;
    keys.add(k);
    if (y === 0 && v.grain[v.cells[i + 3]!]! >= 0) (seen.add(k), q.push([x, y, z]));
  }
  while (q.length) {
    const [x, y, z] = q.pop()!;
    for (let dx = -1; dx <= 1; dx += 1)
      for (let dy = -1; dy <= 1; dy += 1)
        for (let dz = -1; dz <= 1; dz += 1) {
          const k = `${x + dx},${y + dy},${z + dz}`;
          if (!seen.has(k) && keys.has(k)) (seen.add(k), q.push([x + dx, y + dy, z + dz]));
        }
  }
  return seen.size === keys.size;
};
const topM = (v: WorldTreeVariant, yEmbed: -1 | 0) => v.bounds![4] + 1 + yEmbed;

const cases: ReadonlyArray<
  readonly [string, number, number, -1 | 0, number | RegExp, WorldTreeVariant?, number?]
> = [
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
  ['crown-even-0', 12, 12, 0, 12, crown6, 4],
  ['crown-even-embed', 12, 12, -1, 12, crown6, 4],
  ['crown-odd-tight-0', 12, 12, 0, 12, crown6, 3],
  ['crown-odd-0', 18, 18, 0, 18, crown6, 5],
  ['crown-odd-embed', 18, 18, -1, 18, crown6, 5],
  ['crown-fit-control', 6, 6, 0, 6, crown6, 4],
  ['crown-unscaled-cap', 6, 6, 0, 6, crown6, 2],
  ['crown-downscale-cap', 5, 5, 0, 5, crown6, 2],
  ['spread-bad-0', 6, 6, 0, /sp\.crown6.*0\.5/, crown6, 0.5],
];
for (const [
  label,
  minHeightM,
  maxHeightM,
  yEmbed,
  expected,
  variant = trunk12,
  maxSpreadM = 4,
] of cases) {
  const bounds = { speciesId: 'sp', minHeightM, maxHeightM, maxSpreadM };
  if (expected instanceof RegExp) {
    assert.throws(() => resolveTreeVariantForPlacement(variant, bounds, yEmbed), expected, label);
    continue;
  }
  const direct = resolveTreeVariantForPlacement(variant, bounds, yEmbed);
  const pre = resolveTreeVariantForPlacement(variant, bounds, 0);
  const fromPre = resolveTreeVariantForPlacement(pre, bounds, yEmbed);
  const repeat = resolveTreeVariantForPlacement(direct, bounds, yEmbed);
  assert.equal(topM(direct, yEmbed), expected, `${label}: direct`);
  assert.equal(topM(fromPre, yEmbed), expected, `${label}: pre-derived`);
  assert.equal(topM(repeat, yEmbed), expected, `${label}: repeated`);
  assert.equal(fromPre, direct, `${label}: canonical cache`);
  assert.equal(repeat, direct, `${label}: repeat cache`);
  assert.deepEqual(direct.rootFootprint, [0, 0], `${label}: root anchor`);
  if (label === 'crown-fit-control') assert.equal(direct, crown6, `${label}: identity`);
  if (variant === crown6) {
    let [lx0, lx1, lz0, lz1] = [Infinity, -Infinity, Infinity, -Infinity];
    for (let i = 0; i < direct.cells.length; i += 4) {
      if (direct.grain[direct.cells[i + 3]!]! >= 0) continue;
      const [x, , z] = [direct.cells[i]!, direct.cells[i + 1]!, direct.cells[i + 2]!];
      [lx0, lx1, lz0, lz1] = [
        Math.min(lx0, x),
        Math.max(lx1, x),
        Math.min(lz0, z),
        Math.max(lz1, z),
      ];
      assert.ok(
        Math.abs(x) + 0.5 <= maxSpreadM / 2 && Math.abs(z) + 0.5 <= maxSpreadM / 2,
        `${label}: leaf reach (${x},${z})`,
      );
    }
    assert.ok(
      lx0 <= lx1 && lz0 <= lz1 && lx1 - lx0 + 1 <= maxSpreadM && lz1 - lz0 + 1 <= maxSpreadM,
      `${label}: leaf span`,
    );
    assert.equal(isConnected(direct), true, `${label}: connected`);
  }
  assert.equal(
    maxDerivedTreeRadius(bounds, [pre]),
    maxDerivedTreeRadius(bounds, [variant]),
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
  embedded.plan.variant.maxRadius * 2 + 1 <= world.growth.species.english_oak!.maxSpreadM,
  'embedded oak stays inside authored max spread',
);
assert.equal(isConnected(embedded.plan.variant), true, 'embedded oak stays connected');
assert.ok(
  embedded.plan.variant.rootFootprint.some(
    (v, i) => i % 2 === 0 && v === 0 && embedded.plan.variant.rootFootprint[i + 1] === 0,
  ),
  'embedded oak keeps root anchor at origin',
);
assert.ok(
  embedded.plan.variant.canopyClearanceM! - 1 >= world.growth.species.english_oak!.minClearanceM,
);
assert.ok(treeChunkMarginM(world) >= embedded.plan.variant.maxRadius + 2);
console.log('treeplacement: canonical height, impossible intervals, and embedded margin ok');

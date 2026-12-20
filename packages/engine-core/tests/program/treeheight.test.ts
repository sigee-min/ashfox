'use strict';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { TREE_SCALE_TIERS } from '../../src/compiler/world/treeCatalog';
import { resolveTreeStamp } from '../../src/compiler/world/treeStamp';
import { treeChunkMarginM } from '../../src/compiler/world/worldTreePlan';
import type { WorldTreeVariant } from '../../src/compiler/world/treeVariant';
import { prepareDirectoryWorld } from '../support/directoryworld';
import { testGrowth } from '../support/fixtures';
import { loadStdLibsCached } from '../support/stdlibs';
import { testTreePackage } from '../support/trees';

const stdLibs = loadStdLibsCached();
const stdHash = () =>
  crypto.createHash('sha256').update(stdLibs.get('std/world/tree/species')!).digest('hex');
const stdBefore = stdHash();
const allSpecies = Object.keys(testGrowth.species);

const worldFiles = (extra: ReadonlyArray<readonly [string, string]>) => {
  const files = new Map(
    [...stdLibs].map(([spec, source]) => {
      const p = virtualLibraryLogicalPath(spec);
      return [p, { path: p, source }] as const;
    }),
  );
  for (const [p, source] of extra) files.set(p, { path: p, source });
  return files;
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
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dz = -1; dz <= 1; dz++) {
          const k = `${x + dx},${y + dy},${z + dz}`;
          if (!seen.has(k) && keys.has(k)) (seen.add(k), q.push([x + dx, y + dy, z + dz]));
        }
  }
  return seen.size === keys.size;
};

const topM = (v: WorldTreeVariant, yEmbed: -1 | 0) => v.bounds![4] + 1 + yEmbed;
const makeWorld = (imp = '', asset = 'urban_street_tree') => `ashfox 1
world probe {
  import "../structures/trees/${asset}.ashfox" as ${asset};
  ${imp}
  terrain { size = 64u; chunk_size = 64u; seed = 7; sea_level = -20; hydrology { rivers = 0; lakes = false; } }
  region core { landform = continent; at = (0, 0); radius = 60; elevation = 12; climate = temperate; blend = 0; }
  poi tree { asset = ${asset}; at = (0.5, 0.5); }
}`;
const streetPkg = testTreePackage(['urban_street_tree']).files.map(
  (f) => [f.path, f.source] as const,
);
const ovrMod = (body: string) =>
  `ashfox 1 module h_ovr { import "std/world/tree/species" as sp; ${body} }`;

// 1. Default floor >= 12 m across all 10 species (after embed & quantization), leafless snag intact.
assert.equal('minHeightM' in TREE_SCALE_TIERS.street, false);
for (const id of allSpecies) {
  const pkg = testTreePackage([id]).files.map((f) => [f.path, f.source] as const);
  const { world } = prepareDirectoryWorld(
    worldFiles([...pkg, ['assets/worlds/all.ashfox', makeWorld('', id)]]),
    'assets/worlds/all.ashfox',
    [],
  );
  assert.ok(world.growth.species[id]!.minHeightM >= 12, id);
  for (const v of world.trees![id]!) {
    const r = resolveTreeStamp(world, id, 0, 0, v.design);
    assert.equal(r.kind, 'ok', `${id}.${v.design}`);
    assert.equal(r.plan.scale, 1);
    assert.ok(topM(r.plan.variant, r.plan.yEmbed) >= 12, `${id}.${v.design}`);
    assert.equal(r.plan.variant.heightM, r.plan.variant.bounds![4] + 1);
    assert.equal(isConnected(r.plan.variant), true, `${id}.${v.design}`);
  }
  if (id === 'alpine_snag') assert.ok(world.trees![id]!.some((v) => v.canopyClearanceM === null));
  if (id === 'urban_street_tree') assert.ok(world.trees![id]!.every((v) => v.heightM === 12));
}

// 2. Project-owned .ashfox tree_override height overrides (8/12/18 m), determinism, sibling isolation, margin.
for (const [label, h] of [
  ['small', 8],
  ['default', 12],
  ['large', 18],
] as const) {
  const ovr =
    label === 'default'
      ? ''
      : ovrMod(
          `export design h : tree_override { species = sp.urban_street_tree; height = (${h}, ${h}); }`,
        );
  const files = worldFiles([
    ...streetPkg,
    ...(ovr ? [['assets/module/h_ovr.ashfox', ovr] as const] : []),
    [
      'assets/worlds/target.ashfox',
      makeWorld(ovr ? 'import "../module/h_ovr.ashfox" as h_ovr;' : ''),
    ],
    ['assets/worlds/sibling.ashfox', makeWorld()],
  ]);
  const a = prepareDirectoryWorld(files, 'assets/worlds/target.ashfox', []).world;
  const b = prepareDirectoryWorld(files, 'assets/worlds/target.ashfox', []).world;
  const sib = prepareDirectoryWorld(files, 'assets/worlds/sibling.ashfox', []).world;
  const [sa, sb] = [
    resolveTreeStamp(a, 'urban_street_tree', 0, 0),
    resolveTreeStamp(b, 'urban_street_tree', 0, 0),
  ];
  assert.ok(sa.kind === 'ok' && sb.kind === 'ok', label);
  assert.equal(topM(sa.plan.variant, sa.plan.yEmbed), h, label);
  assert.deepEqual(sa.plan.variant.cells, sb.plan.variant.cells, label);
  assert.equal(isConnected(sa.plan.variant), true, label);
  assert.equal(sib.trees!.urban_street_tree![0]!.heightM, 12, label);
  assert.ok(treeChunkMarginM(a) >= sa.plan.variant.maxRadius + 2, label);
}

// 3. Invalid diagnostics: ambiguous duplicate, inverted/zero range, unknown species, infeasible clearance.
const badCases: readonly [string, string, RegExp][] = [
  [
    'ambiguous',
    'export design a : tree_override { species = sp.urban_street_tree; height = (8, 8); } export design b : tree_override { species = sp.urban_street_tree; height = (18, 18); }',
    /Ambiguous tree_override for/,
  ],
  [
    'inverted',
    'export design a : tree_override { species = sp.urban_street_tree; height = (18, 12); }',
    /Invalid height range/,
  ],
  [
    'zero',
    'export design a : tree_override { species = sp.urban_street_tree; height = (0, 12); }',
    /Invalid height range/,
  ],
  [
    'unknown',
    'export design a : tree_override { species = sp.no_such_tree; height = (10, 10); }',
    /Unknown tree_species record/,
  ],
  [
    'clearance',
    'export design a : tree_override { species = sp.urban_street_tree; height = (3, 3); }',
    /canopy clearance/,
  ],
];
for (const [label, body, pattern] of badCases) {
  const files = worldFiles([
    ...streetPkg,
    ['assets/module/h_ovr.ashfox', ovrMod(body)],
    ['assets/worlds/bad.ashfox', makeWorld('import "../module/h_ovr.ashfox" as h_ovr;')],
  ]);
  assert.throws(
    () => prepareDirectoryWorld(files, 'assets/worlds/bad.ashfox', []).world,
    pattern,
    label,
  );
}
assert.equal(stdHash(), stdBefore, 'std/world/tree/species unchanged');
console.log('treeheight: 12m floor, project overrides, diagnostics and connectivity ok');

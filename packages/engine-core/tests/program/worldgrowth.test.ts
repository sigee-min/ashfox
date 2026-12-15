import { collectEntryClosure } from '../../src/project/directory/closure';
import { inspectNativeSource } from '../../src/project/directory/source';
import assert from 'node:assert/strict';
import { planDirectoryWorld } from '../../src/compiler/directory/world';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { treeSource, naturalSource } from '../support/stamps';
import { loadStdLibsCached } from '../support/stdlibs';
import { pickTreePaletteSpecies } from '../../src/compiler/world/treeCatalog';
import { WORLD_BIOME_IDS } from '../../src/project/world/contract';
import { testGrowth, speciesIds } from '../support/fixtures';
const files = new Map<string, { path: string; source: string }>();
const put = (path: string, source: string) => files.set(path, { path, source });
for (const [id, source] of loadStdLibsCached()) put(virtualLibraryLogicalPath(id), source);
const file = 'assets/worlds/forest.ashfox';
const treePath = 'assets/structures/trees/moonwood.ashfox';
put(treePath, treeSource('english_oak').replace('structure english_oak', 'structure moonwood'));
put('assets/structures/nature/deadfall.ashfox', naturalSource('deadfall'));
const species = (
  name: string,
  tag: string,
  width: number,
) => `export design ${name} : tree_species {
 tags = [tree, ${tag}]; tier = forest;
 branches = [mature, spreading, gnarled, tall, grand_oak];
 height = (14, 22); crown = (11, ${width}); trunk = (4, 13); clearance = 2.5;
 bark = arch_oak_log; block = oak_log; leaves = oak;
 habitats = [{ biome = temperate_forest; weight = 1; },{ biome = temperate_grass; weight = 1; }];
}`;
const compile = (extra: string, tag = 'lunar') => {
  put(
    'assets/worlds/species.ashfox',
    `ashfox 1 module grove { ${extra} ${species('moonwood', 'lunar', 17)} }`,
  );
  put(
    file,
    `ashfox 1
world forest {
 import "./species.ashfox" as grove;
 trees { query = { all = [tree, ${tag}]; }; }
 natural { query = { all = [natural, log]; }; }
 terrain { size = 64u; chunk_size = 64u; seed = 5; sea_level = -20; hydrology { rivers = 0; lakes = false; } }
 region meadow { landform = continent; at = (0, 0); radius = 64; elevation = 14; climate = temperate; blend = 0; }
 scatter grove { asset = wild_tree; biome = any; density = 0.3; min_spacing = 8; avoid = [settlements]; }
 scatter logs { asset = oak_log; biome = any; density = 0.3; min_spacing = 8; }
}`,
  );
  const plan = planDirectoryWorld(files, file, []);
  assert.ok(plan.paths.has(treePath));
  return plan.build();
};
const base = compile('');
const deps = collectEntryClosure(
  file,
  [],
  new Map([...files].map(([path, { source }]) => [path, inspectNativeSource(source, path)])),
);
assert.ok(deps.ok, JSON.stringify(deps.ok ? null : deps.failure));
assert.ok(deps.paths.includes(treePath));
assert.ok(deps.paths.includes('assets/structures/nature/deadfall.ashfox'));
assert.deepEqual(Object.keys(base.trees!), ['moonwood']);
assert.deepEqual(Object.keys(base.naturalProps!), ['deadfall']);
assert.ok(base.scatters.some((s) => s.asset === 'moonwood'));
assert.ok(base.scatters.some((s) => s.asset === 'oak_log'));
assert.deepEqual(compile(species('unused', 'distant', 90)).scatters, base.scatters);
assert.throws(() => compile('', 'absent'), /matching trees record/);

// 2. Biome palette: seeded, weight-proportional, and empty for unhosted biomes or no species.
for (const biome of WORLD_BIOME_IDS) {
  for (const u of [0, 0.25, 0.5, 0.999999]) {
    assert.equal(
      pickTreePaletteSpecies(testGrowth, biome, [], u, false),
      null,
      `empty palette in ${biome}`,
    );
  }
}
assert.equal(pickTreePaletteSpecies(testGrowth, 'ocean_floor', [...speciesIds], 0.5, false), null);
assert.equal(
  pickTreePaletteSpecies(testGrowth, 'savanna', ['english_oak', 'scots_pine'], 0.3, false),
  null,
);
const forest = ['english_oak', 'scots_pine'] as const;
const counts: Record<string, number> = { english_oak: 0, scots_pine: 0 };
for (let i = 0; i < 300; i += 1) {
  counts[pickTreePaletteSpecies(testGrowth, 'temperate_forest', forest, i / 300, false)!]! += 1;
}
assert.deepEqual(counts, { english_oak: 200, scots_pine: 100 }, 'weights 1 : 0.5 split exactly');
assert.equal(
  pickTreePaletteSpecies(testGrowth, 'temperate_forest', forest, -1, false),
  'english_oak',
  'u clamps low',
);
assert.equal(
  pickTreePaletteSpecies(testGrowth, 'temperate_forest', forest, 7, false),
  'scots_pine',
  'u clamps high',
);
assert.equal(pickTreePaletteSpecies(testGrowth, 'temperate_forest', forest, 0, true), null);
for (const u of [0, 0.5, 0.99]) {
  assert.equal(
    pickTreePaletteSpecies(testGrowth, 'temperate_forest', [...forest, 'blossom_maple'], u, true),
    'blossom_maple',
  );
}

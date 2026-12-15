import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { getChunkBlockProps } from '../../src/export/targets/gltf/world/worldTreeIndex';
import { sha256 } from '../support/worldgltf';
import { testBiomes } from '../support/look';
import { collectEntryClosure } from '../../src/project/directory/closure';
import { inspectNativeSource } from '../../src/project/directory/source';
import assert from 'node:assert/strict';
import { planDirectoryWorld } from '../../src/compiler/directory/world';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { treeSource, naturalSource } from '../support/stamps';
import { loadStdLibsCached } from '../support/stdlibs';
import { pickTreePaletteSpecies } from '../../src/compiler/world/treeCatalog';
import { testGrowth, speciesIds } from '../support/fixtures';

const file = 'assets/worlds/forest.ashfox';

const species = (
  name: string,
  tag: string,
  width: number,
  offset?: number,
) => `export design ${name} : tree_species {
 ${offset === undefined ? '' : `seed_offset = ${offset};`}
 tags = [tree, ${tag}]; tier = forest;
 branches = [mature, spreading, gnarled, tall, grand_oak];
 height = (14, 22); crown = (11, ${width}); trunk = (4, 13); clearance = 2.5;
 bark = arch_oak_log; block = oak_log; leaves = oak;
 habitats = [{ biome = temperate_forest; weight = 1; },{ biome = temperate_grass; weight = 1; }];
}`;
const treePath = (id: string) => `assets/structures/trees/${id}.ashfox`;
const compile = ({
  id = 'moonwood',
  offset,
  before = '',
  after = '',
  tag = 'lunar',
}: {
  id?: string;
  offset?: number;
  before?: string;
  after?: string;
  tag?: string;
} = {}) => {
  const graph = new Map<string, { path: string; source: string }>();
  const put = (path: string, source: string) => graph.set(path, { path, source });
  for (const [spec, source] of loadStdLibsCached()) put(virtualLibraryLogicalPath(spec), source);
  put('assets/structures/nature/deadfall.ashfox', naturalSource('deadfall'));
  put(treePath(id), treeSource('english_oak').replace('structure english_oak', 'structure ' + id));
  put(
    'assets/worlds/species.ashfox',
    `ashfox 1 module grove { ${before} ${species(id, 'lunar', 17, offset)} ${after} }`,
  );
  put(
    file,
    `ashfox 1
world forest {
 import "./species.ashfox" as grove;
 trees { query = { all = [tree, ${tag}]; }; }
 natural { query = { all = [natural, log]; }; }
 terrain { size = 128u; chunk_size = 64u; streaming = true; seed = 5; sea_level = -20; hydrology { rivers = 0; lakes = false; } }
 region meadow { landform = continent; at = (0, 0); radius = 128; elevation = 14; climate = temperate; blend = 0; }
 scatter grove { asset = wild_tree; biome = any; density = 0.3; min_spacing = 8; avoid = [settlements]; }
 scatter logs { asset = oak_log; biome = any; density = 0.3; min_spacing = 8; }
}`,
  );
  const plan = planDirectoryWorld(graph, file, []);
  assert.ok(plan.paths.has(treePath(id)));
  return { product: plan.build(), graph };
};
const { product: base, graph } = compile();
const deps = collectEntryClosure(
  file,
  [],
  new Map([...graph].map(([path, { source }]) => [path, inspectNativeSource(source, path)])),
);
assert.ok(deps.ok, JSON.stringify(deps.ok ? null : deps.failure));
assert.ok(deps.paths.includes(treePath('moonwood')));
assert.ok(deps.paths.includes('assets/structures/nature/deadfall.ashfox'));
assert.deepEqual(Object.keys(base.trees!), ['moonwood']);
assert.deepEqual(Object.keys(base.naturalProps!), ['deadfall']);
assert.ok(base.scatters.some((s) => s.asset === 'moonwood'));
assert.ok(base.scatters.some((s) => s.asset === 'oak_log'));
assert.throws(() => compile({ tag: 'absent' }), /matching trees record/);

// Compare indexed transforms and complete GLBs, leaving lookup IDs and source paths out.
const placement = (product: typeof base) => {
  const bundle = buildWorldGltfBundle(product);
  assert.equal(bundle.chunks.length, 4);
  const plans = [-64, 0].flatMap((z) =>
    [-64, 0].map((x) => {
      const entries = getChunkBlockProps(product, x, z);
      assert.ok(entries.some((e) => e.tree));
      return entries.map(({ x, groundY, z, stamp: { variant, rotSteps, mirrorX, yEmbed } }) => ({
        x,
        groundY,
        z,
        design: variant.design,
        rotSteps,
        mirrorX,
        yEmbed,
      }));
    }),
  );
  return {
    plans,
    chunks: bundle.chunks.map((c) => sha256(c.glbBytes)),
    horizon: sha256(bundle.horizonGlbBytes),
  };
};
const omitted = placement(base);
const explicit = placement(compile({ offset: -31 }).product);
assert.equal(base.growth.species.moonwood!.salt, 0);
for (const [offset, expected] of [
  [undefined, omitted],
  [-31, explicit],
] as const) {
  const { product } = compile({ id: 'sunwood', offset });
  assert.deepEqual(Object.keys(product.trees!), ['sunwood']);
  assert.equal(product.growth.species.sunwood!.structureRef, 'trees/sunwood');
  assert.equal(product.growth.species.sunwood!.salt, offset ?? 0);
  assert.deepEqual(placement(product), expected);
}
assert.notDeepEqual(explicit.plans, omitted.plans);
explicit.chunks.forEach((hash, i) => assert.notEqual(hash, omitted.chunks[i]));
assert.notEqual(explicit.horizon, omitted.horizon);

const unused = species('unused', 'distant', 90);
for (const extra of [{ before: unused }, { after: unused }]) {
  const { product } = compile(extra);
  assert.deepEqual(product.scatters, base.scatters);
  assert.deepEqual(placement(product), omitted);
}
for (const offset of [-2147483648, 0, 2147483647]) {
  assert.equal(compile({ offset }).product.growth.species.moonwood!.salt, offset);
}
for (const offset of [-2147483649, 2147483648, 0.5]) {
  assert.throws(() => compile({ offset }), /Expected number/);
}

// 2. Biome palette: seeded, weight-proportional, and empty for unhosted biomes or no species.
for (const biome of testBiomes) {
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

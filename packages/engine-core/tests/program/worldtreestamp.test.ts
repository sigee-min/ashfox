import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { resolveWorldStructures } from '../../src/compiler/directory/world';
import { compileWorld } from '../../src/compiler/world';
import type { WorldProduct } from '../../src/compiler/world/contract';
import {
  TREE_PALETTE_ASSET,
  TREE_SPECIES_IDS,
  TREE_SPECIES_META,
  pickTreePaletteSpecies,
  resolveTreeAsset,
  treeCrownRadiusM,
} from '../../src/compiler/world/treeCatalog';
import { scatterPropRadius } from '../../src/compiler/world/landUse';
import { isBlockStampedAsset } from '../../src/export/targets/gltf/world/worldTreeIndex';
import { planTreeStamp, treeChunkMarginM } from '../../src/export/targets/gltf/world/worldTreePlan';
import { WORLD_BIOME_IDS } from '../../src/project/world/contract';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { loadStdLibsCached } from '../support/showcasecache';
import { loadTestTreeCatalog } from '../support/trees';
import { ALL_TREE_IMPORTS, compileTestWorld } from '../support/world';

// 1. TreeSpeciesMeta asset registry: species ids and village aliases resolve, nothing else does.
for (const id of TREE_SPECIES_IDS) {
  const meta = TREE_SPECIES_META[id];
  assert.deepEqual(resolveTreeAsset(id), { speciesId: id, design: null }, `${id} resolves`);
  assert.deepEqual(resolveTreeAsset(`std/${id}`), { speciesId: id, design: null }, 'pkg prefix');
  assert.equal(treeCrownRadiusM(id), meta.maxSpreadM / 2, `${id} crown radius = spread / 2`);
  assert.equal(scatterPropRadius(id), meta.maxSpreadM / 2, `${id} scatter clearance from meta`);
  for (const [alias, design] of Object.entries(meta.assetAliases)) {
    assert.deepEqual(resolveTreeAsset(alias), { speciesId: id, design });
    if (design !== null) assert.ok(meta.variants.includes(design), `${alias} pins a real design`);
  }
}
const ALIASES = TREE_SPECIES_IDS.flatMap((id) => Object.keys(TREE_SPECIES_META[id].assetAliases));
assert.deepEqual(
  [...ALIASES].sort(),
  [
    'apple_tree',
    'birch_tree',
    'grand_linden_tree',
    'grand_oak_tree',
    'oak_tree',
    'pear_tree',
    'pine_tree',
  ],
  'exactly the village/settlement asset aliases stay mapped',
);
for (const retired of ['palm_tree', 'dead_tree', 'spruce_tree', 'maple_tree', 'unknown_species']) {
  assert.equal(resolveTreeAsset(retired), null, `${retired} is not a catalog tree`);
}
assert.equal(resolveTreeAsset(TREE_PALETTE_ASSET), null, 'the palette is not one species');
assert.equal(treeCrownRadiusM('granite_boulder'), null);
assert.equal(scatterPropRadius('granite_boulder'), 1.5);
assert.equal(
  treeCrownRadiusM(TREE_PALETTE_ASSET),
  Math.max(...TREE_SPECIES_IDS.map((id) => TREE_SPECIES_META[id].maxSpreadM)) / 2,
  'a palette reserves the widest catalog crown',
);
assert.ok(isBlockStampedAsset('english_oak') && isBlockStampedAsset(TREE_PALETTE_ASSET));
assert.ok(!isBlockStampedAsset('palm_tree'), 'retired procedural tree ids are no longer stamped');

// 2. Biome palette: seeded, weight-proportional, and empty for unhosted biomes or no species.
for (const biome of WORLD_BIOME_IDS) {
  for (const u of [0, 0.25, 0.5, 0.999999]) {
    assert.equal(pickTreePaletteSpecies(biome, [], u), null, `empty palette in ${biome}`);
  }
}
assert.equal(pickTreePaletteSpecies('ocean_floor', [...TREE_SPECIES_IDS], 0.5), null);
assert.equal(pickTreePaletteSpecies('savanna', ['english_oak', 'scots_pine'], 0.3), null);
const forest = ['english_oak', 'scots_pine'] as const;
const counts: Record<string, number> = { english_oak: 0, scots_pine: 0 };
for (let i = 0; i < 300; i += 1) {
  counts[pickTreePaletteSpecies('temperate_forest', forest, i / 300)!]! += 1;
}
assert.deepEqual(counts, { english_oak: 200, scots_pine: 100 }, 'weights 1 : 0.5 split exactly');
assert.equal(pickTreePaletteSpecies('temperate_forest', forest, -1), 'english_oak', 'u clamps low');
assert.equal(pickTreePaletteSpecies('temperate_forest', forest, 7), 'scots_pine', 'u clamps high');

// 3. Compiled catalog: designs match TreeSpeciesMeta.variants and every variant stands on its root.
const catalog = loadTestTreeCatalog();
for (const id of TREE_SPECIES_IDS) {
  const variants = catalog[id]!;
  assert.deepEqual(
    variants.map((v) => v.design),
    [...TREE_SPECIES_META[id].variants],
  );
  for (const v of variants) {
    assert.ok(v.trunk.length >= 3, `${id}.${v.design} stands on ground-row bark`);
    assert.ok(v.heightM > 0 && v.heightM <= TREE_SPECIES_META[id].maxHeightM + 1, `${id} height`);
    assert.ok(
      v.cells.some((_, i) => i % 4 === 1 && v.cells[i]! < 0),
      `${id} buries roots`,
    );
  }
}

// 4. World import failure paths: species alias, role and id must agree.
const SHOWCASE = path.resolve(__dirname, '../../../../showcase/assets');
const files = new Map<string, string>();
for (const [spec, source] of loadStdLibsCached()) files.set(`library/${spec}.ashfox`, source);
for (const id of ['english_oak', 'silver_birch', 'stone_chapel'] as const) {
  const rel = id === 'stone_chapel' ? `${id}.ashfox` : `trees/${id}.ashfox`;
  files.set(
    `assets/structures/${rel}`,
    fs.readFileSync(path.join(SHOWCASE, 'structures', rel), 'utf8'),
  );
}
const ENTRY = 'assets/worlds/probe.ashfox';
const resolveImport = (line: string) =>
  resolveWorldStructures(
    parseWorldSource(
      `ashfox 1\nworld probe {\n  ${line}\n  terrain { size = 64u; chunk_size = 64u; }\n}\n`,
      ENTRY,
    ),
    ENTRY,
    (p) => files.get(p),
  );
const ok = resolveImport('import "../structures/trees/english_oak.ashfox" as english_oak;');
assert.equal(ok.structures.size, 0, 'tree imports never become settlement structures');
assert.deepEqual(Object.keys(ok.trees), ['english_oak']);
assert.throws(
  () => resolveImport('import "../structures/trees/silver_birch.ashfox" as english_oak;'),
  /same catalog species/,
  'an alias naming another species is rejected',
);
assert.throws(
  () => resolveImport('import "../structures/stone_chapel.ashfox" as english_oak;'),
  /role = tree/,
  'a species alias on a non-tree structure is rejected',
);
assert.throws(
  () => resolveImport('import "../structures/trees/english_oak.ashfox" as big_oak;'),
  /consumed by a settlement building/,
  'a tree import must use its species id as the alias',
);

// 5. Scatter palettes: `wild_tree` draws only imported species hosted by the placement biome.
const PALETTE_SRC = `ashfox 1
world palette_probe {
${ALL_TREE_IMPORTS}
  terrain { size = 128u; chunk_size = 64u; seed = 91; sea_level = -20; hydrology { rivers = 0; lakes = false; } }
  region wood { landform = continent; at = (0, 0); radius = 120; elevation = 20; climate = temperate; blend = 0; }
  scatter wild { asset = wild_tree; biome = any; density = 0.3; min_spacing = 7; avoid = []; }
}`;
const paletteProd = compileTestWorld(parseWorldSource(PALETTE_SRC, 'palette_probe.ashfox'));
assert.ok(paletteProd.scatters.length >= 10, 'palette places trees');
for (const s of paletteProd.scatters) {
  const ref = resolveTreeAsset(s.asset);
  assert.ok(ref && ref.design === null, `${s.asset} is a concrete species id`);
  assert.ok((TREE_SPECIES_META[ref.speciesId].biomeWeights[s.biome] ?? 0) > 0, 'biome hosts it');
}
assert.ok(new Set(paletteProd.scatters.map((s) => s.asset)).size >= 2, 'a multi-species palette');
const again = compileTestWorld(parseWorldSource(PALETTE_SRC, 'palette_probe.ashfox'));
assert.deepEqual(again.scatters, paletteProd.scatters, 'palette draws are stable across compiles');
assert.throws(
  () => compileWorld(parseWorldSource(PALETTE_SRC, 'palette_probe.ashfox')),
  (err: unknown) => err instanceof WorldInputError && err.detail.code === 'world.import',
  'a palette with no compiled tree catalog is a diagnostic, never an empty placement',
);
const bare = { ...paletteProd, trees: undefined };

// 6. Placement plan: seeded per (worldSeed, bx, bz, species); covers every transform and variant.
const planProd: Pick<WorldProduct, 'trees' | 'source'> = paletteProd;
assert.equal(planTreeStamp(planProd, 'unknown_species', 3, 4), null, 'unknown species id');
assert.equal(planTreeStamp(planProd, 'granite_boulder', 3, 4), null, 'non-tree asset');
assert.equal(planTreeStamp(bare, 'english_oak', 3, 4), null, 'species missing from the catalog');
assert.deepEqual(
  planTreeStamp(planProd, 'english_oak', 3, 4),
  planTreeStamp(again, 'english_oak', 3, 4),
);
const reseeded = {
  ...planProd,
  source: { ...planProd.source, terrain: { ...planProd.source.terrain, seed: 92 } },
};
const combos = new Set<string>();
const designs = new Set<string>();
let reseedDiffers = 0;
for (let bz = -12; bz < 12; bz += 1) {
  for (let bx = -12; bx < 12; bx += 1) {
    const plan = planTreeStamp(planProd, 'english_oak', bx, bz)!;
    combos.add(`${plan.rotSteps}:${plan.mirrorX}:${plan.yEmbed}`);
    designs.add(plan.variant.design);
    const other = planTreeStamp(reseeded, 'english_oak', bx, bz)!;
    if (other.variant !== plan.variant || other.rotSteps !== plan.rotSteps) reseedDiffers += 1;
    assert.equal(planTreeStamp(planProd, 'grand_oak_tree', bx, bz)!.variant.design, 'grand_oak');
  }
}
assert.equal(combos.size, 16, '4 rotations x X-mirror x root embed all occur');
assert.deepEqual([...designs].sort(), [...TREE_SPECIES_META.english_oak.variants].sort());
assert.ok(reseedDiffers > 400, 'the world seed drives the plan');

// 7. Cross-chunk index margin follows the widest compiled crown.
const widest = Math.max(...TREE_SPECIES_IDS.flatMap((id) => catalog[id]!.map((v) => v.maxRadius)));
assert.equal(treeChunkMarginM(paletteProd), Math.max(8, widest + 2));
assert.equal(treeChunkMarginM(bare), 8, 'catalog-less worlds keep the natural-prop floor');

console.log(
  'worldtreestamp: TreeSpeciesMeta assets, biome palettes, plans and import gates verified',
);

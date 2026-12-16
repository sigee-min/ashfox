import { testBiomes } from '../support/look';
import { speciesIds, speciesProfiles } from '../support/fixtures';
import assert from 'node:assert/strict';

import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { compileTestWorld, testWorldTrees } from '../support/world';
import { compileWithStdLook } from '../support/look';

/*
 * A world tree rule that no imported tree-tagged species can stamp is a compile-time
 * `world.import` diagnostic on the authored rule, never a silent empty placement.
 */

const treeWorld = (imports: readonly string[], body: string): string =>
  `ashfox 1
world tree_gate {
${imports.map((id) => `  import "../structures/trees/${id}.ashfox" as ${id};`).join('\n')}
  terrain { size = 64u; chunk_size = 64u; seed = 5; sea_level = -20; hydrology { rivers = 0; lakes = false; } }
  region meadow { landform = continent; at = (0, 0); radius = 64; elevation = 14; climate = temperate; blend = 0; }
${body}
}`;

const SCATTER = (asset: string, biome = 'any'): string =>
  `  scatter grove { asset = ${asset}; biome = ${biome}; density = 0.3; min_spacing = 8; avoid = [settlements]; }`;

const expectImportFailure = (
  label: string,
  source: string,
  fragments: readonly string[],
  diagnosticFile = 'tree_gate.ashfox',
): void => {
  const unit = parseWorldSource(source, 'tree_gate.ashfox');
  assert.throws(
    () => compileTestWorld(unit),
    (err: unknown) => {
      assert.ok(err instanceof WorldInputError, `${label}: WorldInputError`);
      assert.equal(err.detail.code, 'world.import', `${label}: code`);
      assert.equal(err.detail.file, diagnosticFile, `${label}: file`);
      assert.ok(err.detail.span, `${label}: points at the authored rule`);
      for (const f of fragments)
        assert.ok(err.message.includes(f), `${label}: ${f} in ${err.message}`);
      return true;
    },
    label,
  );
};

// A species id without its species import names the missing import.
expectImportFailure('species without import', treeWorld([], SCATTER('scots_pine')), [
  'scatter grove asset scots_pine',
  'import "../structures/trees/scots_pine.ashfox" as scots_pine',
  'scots_pine not imported',
]);
expectImportFailure(
  'species id without import',
  treeWorld(['english_oak'], SCATTER('silver_birch')),
  ['silver_birch not imported'],
);
expectImportFailure(
  'poi species without import',
  treeWorld([], '  poi old_oak { asset = english_oak; at = (2.5, 3.5); }'),
  ['poi old_oak asset english_oak', 'english_oak not imported'],
);
// The retired #344 village aliases are hard-cut: even with every species imported they fail.
for (const alias of [
  'oak_tree',
  'grand_oak_tree',
  'pine_tree',
  'birch_tree',
  'apple_tree',
  'pear_tree',
  'grand_linden_tree',
]) {
  expectImportFailure(`retired alias ${alias}`, treeWorld(speciesIds, SCATTER(alias)), [
    `unknown tree asset ${alias}`,
  ]);
}
// A retired or unknown `*_tree` id is never a silent marker.
expectImportFailure('retired tree id', treeWorld(['savanna_cypress'], SCATTER('palm_tree')), [
  'unknown tree asset palm_tree',
]);
// The biome palette needs an imported species that grows in one of the rule's biomes.
expectImportFailure('empty palette', treeWorld([], SCATTER('wild_tree')), [
  'no tree species imported',
]);
const barren = speciesIds.flatMap((id) =>
  testBiomes
    .filter((b) => (speciesProfiles[id]!.biomeWeights[b] ?? 0) === 0)
    .map((b) => [id, b] as const),
)[0];
assert.ok(barren, 'some species has a biome it never grows in');
expectImportFailure(
  'palette with no growing species',
  treeWorld([barren[0]], SCATTER('wild_tree', `[${barren[1]}]`)),
  [`imported ${barren[0]}`],
);
expectImportFailure(
  'palette poi',
  treeWorld(['english_oak'], '  poi grove { asset = wild_tree; at = (2.5, 3.5); }'),
  ['poi grove asset wild_tree'],
);
// Direct compiles without a tree catalog fail the same way.
assert.throws(
  () =>
    compileWithStdLook(
      parseWorldSource(treeWorld(['scots_pine'], SCATTER('scots_pine')), 'g.ashfox'),
      {
        structures: new Map(),
        file: 'g.ashfox',
      },
    ),
  (err: unknown) => err instanceof WorldInputError && err.message.includes('scots_pine'),
);

// Imported species compile and only they reach the product catalog.
const unit = parseWorldSource(
  treeWorld(
    ['scots_pine', 'english_oak'],
    `${SCATTER('scots_pine')}\n  poi old_oak { asset = english_oak; at = (2.5, 3.5); }`,
  ),
  'tree_gate.ashfox',
);
assert.deepEqual(Object.keys(testWorldTrees(unit)).sort(), ['english_oak', 'scots_pine']);
expectImportFailure(
  'missing file with a known species alias',
  treeWorld(['english_oak'], SCATTER('english_oak')).replace(
    'trees/english_oak.ashfox',
    'trees/missing.ashfox',
  ),
  ['trees/missing.ashfox'],
  'assets/worlds/tree_gate.ashfox',
);
const product = compileTestWorld(unit);
const oak = product.pois.find((poi) => poi.name === 'old_oak');
assert.deepEqual(oak?.position, [2.5, 0, 3.5]);
assert.deepEqual(Object.keys(product.trees ?? {}).sort(), ['english_oak', 'scots_pine']);
assert.ok(
  product.scatters.some((s) => s.asset === 'scots_pine'),
  'imported species scatters',
);
// Natural block props pass the tree gate but need their own prop-tagged family import.
expectImportFailure('natural without import', treeWorld([], SCATTER('granite_boulder')), [
  'scatter grove asset granite_boulder',
  'import "../structures/nature/natural_boulder.ashfox" as natural_boulder',
]);
const rockSource = treeWorld([], SCATTER('granite_boulder')).replace(
  'world tree_gate {\n',
  'world tree_gate {\n  import "../structures/nature/natural_boulder.ashfox" as natural_boulder;',
);
const rocks = compileTestWorld(parseWorldSource(rockSource, 'tree_gate.ashfox'));
assert.deepEqual(Object.keys(rocks.trees ?? {}), [], 'natural props add no tree species');

console.log('worldtreeimport: unresolved tree scatters and POIs fail with world.import');

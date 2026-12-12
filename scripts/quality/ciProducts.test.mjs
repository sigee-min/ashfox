import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { buildTestClosureIndex } from './ciTestClosure.mjs';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { productInputs, standardProducts, readProductSnapshot } = require('./ciProducts.js');
const root = path.resolve(import.meta.dirname, '../..');
const index = buildTestClosureIndex(root);
const select = productInputs([index]);
const plan = (file) => select([file]);
const world = 'packages/engine-core/src/compiler/world/compile.ts';
const modulePath = 'docs/showcase/assets/module/fox/fox_fur.ashfox';
assert.ok(plan(modulePath).fixtures.includes('docs/showcase/assets/models/red_fox.ashfox'));
assert.ok(!plan(modulePath).fixtures.includes('docs/showcase/assets/sounds/claw_hit.ashfox'));
const sound = 'docs/showcase/assets/sounds/arcane_cast.ashfox';
assert.deepEqual(plan(world).domains, ['worlds']);
assert.deepEqual(plan(sound).domains, ['sounds']);
assert.deepEqual(plan('docs/showcase/assets/sounds/storm.ashfox').domains, ['sounds', 'packs']);
assert.equal(plan('packages/library/sdk/spec/worldManifest.ts').full, true);
assert.deepEqual(plan('packages/engine-core/src/export/targets/gltf/build.ts').domains, []);
const disjoint = 'packages/engine-core/src/export/targets/gltf/build.ts';
assert.ok(index.graphIndex.sources.has(path.join(root, disjoint)));
const oldRuntime = new Map(index.graphIndex.runtime);
oldRuntime.unresolved = new Set();
const importer = path.join(root, world);
oldRuntime.set(importer, [...oldRuntime.get(importer), path.join(root, disjoint)]);
const prior = { graphIndex: { runtime: oldRuntime }, overlay: new Map() };
assert.deepEqual(productInputs([index, prior])([disjoint]).domains, ['worlds']);

const snapshot = readProductSnapshot();
const pkg = snapshot.config.packages.find((p) => p.name === 'sounds');
const entry = { name: 'custom_cast', path: 'custom_cast.ashfox' };
const source = snapshot.files
  .find((f) => f.path === 'assets/sounds/arcane_cast.ashfox')
  .source.replace('sound arcane_cast', 'sound custom_cast');
const custom = {
  ...snapshot,
  files: [...snapshot.files, { path: pkg.root + '/' + entry.path, source }],
  config: {
    ...snapshot.config,
    exports: [
      ...snapshot.config.exports,
      {
        name: entry.name,
        entry: { packageName: pkg.name, entryName: entry.name },
        format: 'wav',
        directory: 'dist/sounds/' + entry.name,
      },
    ],
    packages: snapshot.config.packages.map((p) =>
      p === pkg
        ? { ...p, manifest: { ...p.manifest, entries: [...p.manifest.entries, entry] } }
        : p,
    ),
  },
};
const authored = productInputs([index], custom)(['docs/showcase/assets/sounds/custom_cast.ashfox']);
assert.deepEqual(authored.domains, ['sounds']);
assert.deepEqual(authored.packs, []);
assert.equal(authored.kind, 'sound');
const { narrowSnapshotToDomains } = require('./productSubset');
const all = standardProducts(select(null), [], snapshot);
const reduced = narrowSnapshotToDomains(
  snapshot,
  all.domains,
  all.packs,
  all.entries,
  all.packSources,
).snapshot;
assert.ok(reduced.files.length < snapshot.files.length);
assert.ok(reduced.config.exports.some((exp) => exp.format === 'glb'));
assert.ok(reduced.config.exports.some((exp) => exp.name === 'cbd_towers'));
assert.deepEqual(
  reduced.config.packs.map((p) => p.name),
  snapshot.config.packs.map((p) => p.name),
);
assert.ok(reduced.config.packs.every((p) => p.assets.length > 0 && p.assets.length <= 4));
const configOnly = standardProducts(
  select(null),
  ['docs/showcase/.ashfoxworkspace'],
  custom,
  snapshot.configuration,
);
assert.ok(configOnly.entries.includes('assets/sounds/custom_cast.ashfox'));
const slash = 'docs/showcase/assets/sounds/sword_slash.ashfox';
const fallback = standardProducts(select(null), [slash], snapshot);
assert.ok(fallback.entries.includes(slash.slice('docs/showcase/'.length)));
assert.ok(fallback.packSources.voxel_game.includes('sword_slash'));
const affected = standardProducts(
  authored,
  ['docs/showcase/assets/sounds/custom_cast.ashfox'],
  custom,
);
assert.ok(affected.entries.includes('assets/sounds/custom_cast.ashfox'));
// Exercise the production compiler and oracle at both scales. The same
// authored duration change must alter emitted bytes with either inventory.
const { collectAllDomains, compareReports } = require('./products');
const { resolveDomainBuildEntry } = require('@ashfox/asset-build/entries/table');
const build = require(resolveDomainBuildEntry('sound'));
const compiled = await collectAllDomains(build, null, {
  scope: affected,
  rawSnapshot: custom,
  noCache: true,
});
const output = compiled.reports.sounds.inputs[0];
assert.ok(output.assets.some((asset) => asset.id === entry.name));
assert.ok(output.files.some((file) => file.path.startsWith('assets/custom_cast/')));
const small = standardProducts(
  select(['docs/showcase/assets/sounds/claw_hit.ashfox']),
  [],
  snapshot,
);
const pair = [...small.entries, 'assets/sounds/arcane_cast.ashfox'];
const fixture = narrowSnapshotToDomains(snapshot, ['sounds'], [], pair).snapshot;
const changed = {
  ...fixture,
  files: fixture.files.map((file) =>
    file.path.endsWith('/claw_hit.ashfox')
      ? { ...file, source: file.source.replace('duration = 0.58s;', 'duration = 0.59s;') }
      : file,
  ),
};
for (const entries of [small.entries, undefined]) {
  const scope = { domains: ['sounds'], packs: [], entries };
  const compile = async (rawSnapshot) =>
    (await collectAllDomains(build, null, { scope, rawSnapshot, noCache: true })).reports.sounds;
  const first = await compile(fixture);
  assert.deepEqual(compareReports(first, await compile(fixture)), []);
  assert.match(compareReports(first, await compile(changed))[0], /output changed .*claw_hit/);
}
console.log('CI product planning fixtures passed');

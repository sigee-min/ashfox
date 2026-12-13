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
const modulePath = 'docs/showcase/assets/module/quay/quay.ashfox';
assert.ok(plan(modulePath).fixtures.includes('docs/showcase/assets/structures/kiln_hall.ashfox'));
assert.ok(!plan(modulePath).fixtures.includes('docs/showcase/assets/sounds/leaf_steps.ashfox'));
const sound = 'docs/showcase/assets/sounds/ferry_bell.ashfox';
assert.deepEqual(plan(world).domains, ['worlds']);
assert.deepEqual(plan(sound).domains, ['sounds', 'packs']);
assert.deepEqual(plan('docs/showcase/assets/sounds/evening_marsh.ashfox').domains, [
  'sounds',
  'packs',
]);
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
  .find((f) => f.path === 'assets/sounds/ferry_bell.ashfox')
  .source.replace('sound ferry_bell', 'sound custom_cast');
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
const workspace = 'docs/showcase/.ashfoxworkspace';
const historical = JSON.stringify({ ...JSON.parse(snapshot.configuration), version: 2 });
const narrow = plan(sound);
const full = select(null);
const migrated = standardProducts(narrow, [workspace], snapshot, historical);
assert.deepEqual(
  migrated,
  standardProducts({ ...full, fixtures: narrow.fixtures }, [workspace], snapshot),
);
const complete = narrowSnapshotToDomains(
  snapshot,
  migrated.domains,
  migrated.packs,
  migrated.entries,
  migrated.packSources,
).snapshot;
assert.deepEqual(complete.config.packages, snapshot.config.packages);
assert.deepEqual(complete.config.exports, snapshot.config.exports);
assert.deepEqual(complete.config.packs, snapshot.config.packs);
const overlay = new Map([[path.join(root, workspace), historical]]);
assert.deepEqual(productInputs([index, { ...prior, overlay }])([sound]), {
  ...full,
  fixtures: narrow.fixtures,
});
assert.throws(
  () =>
    standardProducts(narrow, [workspace], { ...snapshot, configuration: historical }, historical),
  /expected root configuration version 1/,
);
assert.deepEqual(
  standardProducts(narrow, [workspace], snapshot, snapshot.configuration),
  standardProducts(narrow, [], snapshot),
);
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
assert.ok(reduced.config.exports.some((exp) => exp.name === 'dawn_salt_flats'));
assert.deepEqual(
  reduced.config.packs.map((p) => p.name),
  snapshot.config.packs.map((p) => p.name),
);
assert.deepEqual(Object.fromEntries(reduced.config.packs.map((p) => [p.name, p.assets.length])), {
  coastal_gallery: 5,
  coastal_audio: 1,
  voxel_game: 2,
});
const configOnly = standardProducts(
  select(null),
  ['docs/showcase/.ashfoxworkspace'],
  custom,
  snapshot.configuration,
);
assert.ok(configOnly.entries.includes('assets/sounds/custom_cast.ashfox'));
const chime = 'docs/showcase/assets/sounds/glass_chime.ashfox';
const fallback = standardProducts(select(null), [chime], snapshot);
assert.ok(fallback.entries.includes(chime.slice('docs/showcase/'.length)));
assert.ok(fallback.packSources.voxel_game.includes('glass_chime'));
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
  select(['docs/showcase/assets/sounds/leaf_steps.ashfox']),
  [],
  snapshot,
);
const pair = [...small.entries, 'assets/sounds/ferry_bell.ashfox'];
const fixture = narrowSnapshotToDomains(snapshot, ['sounds'], [], pair).snapshot;
const changed = {
  ...fixture,
  files: fixture.files.map((file) =>
    file.path.endsWith('/leaf_steps.ashfox')
      ? { ...file, source: file.source.replace('duration = 1.2s;', 'duration = 1.21s;') }
      : file,
  ),
};
for (const entries of [small.entries, undefined]) {
  const scope = { domains: ['sounds'], packs: [], entries };
  const compile = async (rawSnapshot) =>
    (await collectAllDomains(build, null, { scope, rawSnapshot, noCache: true })).reports.sounds;
  const first = await compile(fixture);
  assert.deepEqual(compareReports(first, await compile(fixture)), []);
  assert.match(compareReports(first, await compile(changed))[0], /output changed .*leaf_steps/);
}
console.log('CI product planning fixtures passed');

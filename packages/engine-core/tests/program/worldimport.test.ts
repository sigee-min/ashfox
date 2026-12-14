import { createRecordScope } from '../../src/project/stdlib/records';
import { loadStdLibsCached } from '../support/showcasecache';
import { moduleOnlyViolation } from '../../src/project/directory/canonicalLayout';
import assert from 'node:assert/strict';

import { compileDirectoryWorkspace } from '../support/camera';
import { WorldInputError, parseWorldSource } from '../../src/project/world';

// Regression: world imports were accepted and tracked, but no world construct ever consumed the alias.
// Imports now name structure sources for settlement `place`; any other import still fails closed.
const wsCfg = JSON.stringify({
  format: 'ashfox-workspace',
  version: 1,
  name: 'world_mod',
  packages: [
    {
      name: 'world_mod',
      root: 'assets',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        dependencies: [],
        entries: [{ name: 'mod_world', path: 'worlds/mod_world.ashfox' }],
        modules: [{ subpath: './shared', path: 'module/shared.ashfox' }],
      },
    },
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: [
    {
      name: 'mod_world',
      entry: { packageName: 'world_mod', entryName: 'mod_world' },
      format: 'glb',
      directory: 'dist/world',
    },
  ],
});
const modCompiled = compileDirectoryWorkspace(wsCfg, [
  {
    path: 'assets/module/shared.ashfox',
    source: 'ashfox 1\nmodule shared {}\n',
  },
  {
    path: 'assets/worlds/mod_world.ashfox',
    source: `ashfox 1
world mod_world {
  import "../module/shared.ashfox" as shared;
  terrain { size = 128u; chunk_size = 64u; seed = 2; }
  region core { landform = continent; at = (0, 0); radius = 50; elevation = 32; climate = temperate; }
}`,
  },
]);
// A module import no `place` consumes fails closed instead of being a silent no-op.
assert.equal(modCompiled.ok, false);
assert.match(JSON.stringify(modCompiled.diagnostics), /world\.import/);
assert.throws(
  () =>
    parseWorldSource(
      'ashfox 1\nworld themed {\n  import "std/core/theme/medieval_kingdom" as theme;\n  terrain { size = 128u; chunk_size = 64u; seed = 2; }\n}',
      'themed.ashfox',
    ),
  (error: unknown) =>
    error instanceof WorldInputError &&
    error.detail.code === 'world.import' &&
    error.diagnostics[0]?.location?.line === 3 &&
    error.diagnostics[0]?.location?.column === 3,
);

const standard = 'std/asset/notice_board';
const libraries = new Map(loadStdLibsCached());
const compileAsset = (lib: ReadonlyMap<string, string>, spec = standard) =>
  compileDirectoryWorkspace(
    JSON.stringify({
      ...JSON.parse(wsCfg),
      packages: JSON.parse(wsCfg).packages.map((pkg: { manifest: object }) => ({
        ...pkg,
        manifest: { ...pkg.manifest, modules: [] },
      })),
    }),
    [
      {
        path: 'assets/worlds/mod_world.ashfox',
        source: `ashfox 1
world mod_world {
 import "${spec}" as board;
 terrain { size = 64u; chunk_size = 64u; seed = 13; hydrology { rivers = 0; lakes = false; } }
 region flat { landform = continent; at = (0, 0); radius = 64; elevation = 12; climate = temperate; blend = 0; }
 scatter boards { asset = notice_board; biome = any; density = 0.25; min_spacing = 9; }
}`,
      },
    ],
    lib,
  );
assert.ok(libraries.has(standard));
const result = compileAsset(libraries);
assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
assert.equal(result.products.length, 1);
const product = result.products[0]!;
assert.ok(product.kind === 'world');
assert.ok(product.world.models?.has('notice_board'));
assert.ok(product.world.scatters.some((item) => item.asset === 'notice_board'));
libraries.set(
  'std/asset/signs',
  `ashfox 1 module signs {
 import "./notice_board.ashfox" as notice;
 export design board : asset_ref { source = notice; }
}`,
);
const linked = compileAsset(libraries, 'std/asset/signs');
assert.ok(linked.ok, linked.ok ? '' : JSON.stringify(linked.diagnostics));
const linkedWorld = linked.products[0]!;
assert.ok(linkedWorld.kind === 'world');
assert.deepEqual(
  linkedWorld.world.models?.get('notice_board')?.scene,
  product.world.models!.get('notice_board')!.scene,
);
assert.equal(linked.products.length, 1);
libraries.set('std/asset/unused', 'invalid source');
const unused = compileAsset(libraries);
assert.ok(unused.ok);
assert.equal(unused.buildKey, result.buildKey);
for (const kind of ['model', 'structure'] as const) {
  assert.equal(moduleOnlyViolation('library/std/asset/sample.ashfox', kind), null);
  assert.equal(
    moduleOnlyViolation('library/std/core/sample.ashfox', kind)?.code,
    'layout.module-only',
  );
}
assert.equal(
  moduleOnlyViolation('library/std/asset/sample.ashfox', 'sprite')?.code,
  'layout.module-only',
);

const records = new Map([
  ['one.ashfox', 'ashfox 1 module one { export design Brook : ambience_preset { layers = []; } }'],
  [
    'two.ashfox',
    'ashfox 1 module two { import "./one.ashfox" as source; export design Autumn : ambience_preset { layers = []; } }',
  ],
]);
const { records: registry } = createRecordScope(records.keys(), (path) => records.get(path));
assert.deepEqual(
  registry.all('ambience_preset').map((r) => r.id),
  ['Autumn', 'Brook'],
);
assert.equal(
  registry.get('ambience_preset', { id: 'Brook', file: 'probe.ashfox' }).file,
  'one.ashfox',
);
assert.throws(
  () => registry.get('ambience_preset', { id: 'Brok', file: 'probe.ashfox' }),
  /Did you mean "Brook"/,
);
assert.equal(
  registry.get('ambience_preset', { file: 'two.ashfox', id: 'source.Brook' }).id,
  'Brook',
);
for (const id of ['unknown.Brook', 'source.Autumn']) {
  assert.throws(
    () => registry.get('ambience_preset', { file: 'two.ashfox', id }),
    /Unknown ambience_preset/,
  );
}
assert.throws(
  () =>
    createRecordScope(['one.ashfox'], () =>
      records.get('one.ashfox')!.replace('layers = [];', 'layers = []; check bad = false;'),
    ),
  /Brook.bad/,
);
records.set('two.ashfox', records.get('one.ashfox')!);
assert.throws(
  () => createRecordScope(records.keys(), (path) => records.get(path)),
  /Brook.*one\.ashfox.*two\.ashfox/,
);

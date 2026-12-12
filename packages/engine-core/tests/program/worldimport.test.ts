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

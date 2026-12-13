import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Snapshot } from '@ashfox/asset-build';
import {
  ASHFOX_WORKSPACE_FORMAT,
  ASHFOX_WORKSPACE_VERSION,
  compileDirectoryWorkspace,
  readDirectoryWorkspace,
  DEFAULT_ASHFOX_SETTINGS,
  type AshfoxSettingsOverride,
} from '@ashfox/engine-core';
import { planWorkspaceExecution } from '../../../../packages/asset-build/src/node/entryPlan';
import { resolveBuildOptions } from '../../../../packages/asset-build/src/node/planLayout';
import { resolveStdLibraryFiles } from '../../../../packages/asset-build/src/node/stdlib';
import { testTreePackage } from '../../../../packages/engine-core/tests/support/trees';
import { VILLAGE_TREE_IMPORTS } from '../../../../packages/engine-core/tests/support/world';
import { testPropWorkspace } from '../../../../packages/engine-core/tests/support/propbundle';

import { STRUCTURES } from './support/worldparallel';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-identity-'));
const cache = { directory, enabled: true, fingerprint: 'fixed' };
// Recompile the same geometry across settings with minimal texture rasterization.
const props = testPropWorkspace(['cow', 'sheep'], 1);
const trees = testTreePackage();
const source = `ashfox 1
world amber_delta {
  import "../models/livestock/cow.ashfox" as cow;
  import "../models/livestock/sheep.ashfox" as sheep;
${VILLAGE_TREE_IMPORTS}
  terrain { size = 128u; chunk_size = 64u; seed = 21; sea_level = 0; ocean_floor = -16; hydrology { rivers = 1; lakes = true; } }
  region slope_hills { landform = continent; at = (0, 0); radius = 60; elevation = 42; climate = temperate; blend = 12; ruggedness = 0.5; }
  settlement copper_hollow {
    at = (-16, -16);
    plan = hillside;
    center = hearth;
  }
}`;
const worldPackage = {
  name: 'valleys',
  root: 'assets/worlds',
  manifest: {
    format: 'ashfox-package',
    version: 1,
    dependencies: [],
    entries: [{ name: 'amber_delta', path: 'amber_delta.ashfox' }],
    modules: [],
  },
};
const structurePackage = {
  ...worldPackage,
  name: 'cottages',
  root: 'assets/structures',
  manifest: {
    ...worldPackage.manifest,
    entries: STRUCTURES.map(({ name }) => ({ name, path: `${name}.ashfox` })),
  },
};

function fixture(world: boolean, settings?: AshfoxSettingsOverride): Snapshot {
  const configuration = JSON.stringify({
    format: ASHFOX_WORKSPACE_FORMAT,
    version: ASHFOX_WORKSPACE_VERSION,
    name: 'identity',
    settings,
    packages: world ? [worldPackage, trees.package, ...props.packages] : [structurePackage],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'build' },
    exports: [],
  });
  const files = resolveStdLibraryFiles(
    world
      ? [{ path: 'assets/worlds/amber_delta.ashfox', source }, ...trees.files, ...props.files]
      : STRUCTURES.map(({ name, source }) => ({
          path: `assets/structures/${name}.ashfox`,
          source,
        })),
    trees.libs,
  );
  return {
    configuration,
    config: readDirectoryWorkspace(configuration),
    files,
    input: '.ashfoxworkspace',
    root: directory,
    hash: '',
  };
}
function compare(snapshot: Snapshot, settings?: AshfoxSettingsOverride) {
  const direct = compileDirectoryWorkspace(
    snapshot.configuration,
    snapshot.files,
    undefined,
    settings,
  );
  if (!direct.ok) throw new Error(JSON.stringify(direct.diagnostics));
  const options = resolveBuildOptions(snapshot, { settings });
  const plan = planWorkspaceExecution(snapshot, cache, [], options.settings);
  assert.equal(plan.sourceHash, direct.sourceHash);
  assert.equal(plan.buildKey, direct.buildKey);
  const village = direct.products.find((p) => p.kind === 'world')?.world.settlements[0]?.village;
  return {
    sourceHash: direct.sourceHash,
    buildKey: direct.buildKey,
    dressing: village?.dressing,
    count: village?.props.length,
  };
}
const low = { world: { village: { dressing: 'low' } } } as const;
const high = { world: { village: { dressing: 'high' } } } as const;
try {
  const snapshot = fixture(true);
  const a = compare(snapshot, low);
  const b = compare(snapshot, high);
  assert.equal(a.dressing, 'low');
  assert.equal(b.dressing, 'high');
  assert.ok(b.count! > a.count!);
  assert.equal(a.sourceHash, b.sourceHash);
  assert.notEqual(a.buildKey, b.buildKey);
  assert.deepEqual(compare(snapshot, low), a);
  assert.deepEqual(compare(snapshot), compare(snapshot, DEFAULT_ASHFOX_SETTINGS));
  assert.deepEqual(
    compare(snapshot, { world: { aoStrength: 0.3, ...high.world } }),
    compare(snapshot, { world: { ...high.world, aoStrength: 0.3 } }),
  );
  const configured = fixture(true, low);
  const reset = compare(configured, DEFAULT_ASHFOX_SETTINGS);
  const dispatch = resolveBuildOptions(configured, { settings: DEFAULT_ASHFOX_SETTINGS });
  assert.equal(dispatch.settings?.world.village.dressing, reset.dressing);
  assert.equal(reset.dressing, DEFAULT_ASHFOX_SETTINGS.world.village.dressing);
  assert.notEqual(reset.buildKey, compare(configured).buildKey);
  const invalid = { world: { aoStrength: 2 } };
  assert.throws(() => resolveBuildOptions(snapshot, { settings: invalid }), {
    code: 'settings.invalid',
  });
  const structures = fixture(false);
  assert.deepEqual(compare(structures, low), compare(structures, high));
} finally {
  fs.rmSync(directory, { recursive: true, force: true });
}

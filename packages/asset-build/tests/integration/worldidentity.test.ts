import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Snapshot } from '@ashfox/asset-build';
import {
  ASHFOX_WORKSPACE_FORMAT,
  ASHFOX_WORKSPACE_VERSION,
  DEFAULT_ASHFOX_SETTINGS,
  compileDirectoryWorkspace,
  readDirectoryWorkspace,
  type AshfoxSettingsOverride,
} from '@ashfox/engine-core';
import { planWorkspaceExecution } from '../../../../packages/asset-build/src/node/entryPlan';
import { resolveBuildOptions } from '../../../../packages/asset-build/src/node/planLayout';
import { resolveStdLibraryFiles } from '../../../../packages/asset-build/src/node/stdlib';
import { STRUCTURES } from '../../../../packages/engine-core/tests/support/parallelVale';
import { testPropWorkspace } from '../../../../packages/engine-core/tests/support/propbundle';
import { testTreePackage } from '../../../../packages/engine-core/tests/support/trees';
import { VILLAGE_TREE_IMPORTS } from '../../../../packages/engine-core/tests/support/world';

const props = testPropWorkspace(['cow', 'sheep'], 1);
const trees = testTreePackage();
const source = `ashfox 1
world amber_delta {
  import "../models/livestock/cow.ashfox" as cow;
  import "../models/livestock/sheep.ashfox" as sheep;
${VILLAGE_TREE_IMPORTS}
  terrain { size = 128u; chunk_size = 64u; seed = 21; sea_level = 0; ocean_floor = -16; hydrology { rivers = 1; lakes = true; } }
  region slope_hills { landform = continent; at = (0, 0); radius = 60; elevation = 42; climate = temperate; blend = 12; ruggedness = 0.5; }
  settlement copper_hollow { at = (-16, -16); plan = hillside; center = hearth; }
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

const low = { world: { village: { prop_density: 0 } } } as const;
const high = { world: { village: { prop_density: 2 } } } as const;

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-identity-'));
const fixture = (world: boolean, settings?: AshfoxSettingsOverride): Snapshot => {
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
      : STRUCTURES.map(({ name, source: s }) => ({
          path: `assets/structures/${name}.ashfox`,
          source: s,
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
};

const compare = (snapshot: Snapshot, settings?: AshfoxSettingsOverride) => {
  const direct = compileDirectoryWorkspace(
    snapshot.configuration,
    snapshot.files,
    undefined,
    settings,
  );
  if (!direct.ok) throw new Error(JSON.stringify(direct.diagnostics));
  const options = resolveBuildOptions(snapshot, { settings });
  const plan = planWorkspaceExecution(
    snapshot,
    { directory: snapshot.root, enabled: true, fingerprint: 'fixed' },
    [],
    options.settings,
  );
  assert.equal(plan.sourceHash, direct.sourceHash);
  assert.equal(plan.buildKey, direct.buildKey);
  const world = direct.products.find((p) => p.kind === 'world')?.world;
  const village = world?.settlements[0]?.village;
  if (world && village) {
    assert.ok(world.models?.has('village_hearth') && !world.models.has('modern_streetlight'));
    assert.ok(
      world.fixtures.village_hearth.geometry && !world.fixtures.modern_streetlight.geometry,
    );
  }
  return {
    sourceHash: direct.sourceHash,
    buildKey: direct.buildKey,
    dressing: village?.dressing,
    count: village?.props.length,
  };
};

try {
  const snapshot = fixture(true);
  const a = compare(snapshot, low);
  const b = compare(snapshot, high);
  assert.equal(a.dressing, 'low');
  assert.equal(b.dressing, 'high');
  assert.ok(b.count! > a.count!);
  assert.equal(a.sourceHash, b.sourceHash);
  assert.notEqual(a.buildKey, b.buildKey);
  assert.deepEqual(
    compare(snapshot, { world: { aoStrength: 0.3, ...high.world } }),
    compare(snapshot, { world: { ...high.world, aoStrength: 0.3 } }),
  );
  assert.deepEqual(compare(snapshot), compare(snapshot, DEFAULT_ASHFOX_SETTINGS));
  const configured = fixture(true, low);
  const reset = compare(configured, DEFAULT_ASHFOX_SETTINGS);
  assert.equal(
    resolveBuildOptions(configured, { settings: DEFAULT_ASHFOX_SETTINGS }).settings?.world.village
      .prop_density,
    1,
  );
  assert.equal(reset.dressing, 'medium');
  assert.notEqual(reset.buildKey, compare(configured).buildKey);
  assert.throws(() => resolveBuildOptions(snapshot, { settings: { world: { aoStrength: 2 } } }), {
    code: 'settings.invalid',
  });
  const structures = fixture(false);
  assert.deepEqual(compare(structures, low), compare(structures, high));
} finally {
  fs.rmSync(directory, { recursive: true, force: true });
}

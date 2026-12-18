import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkNodeSnapshot, compileNodeBundle, type Snapshot } from '@ashfox/asset-build';
import {
  ASHFOX_WORKSPACE_FORMAT,
  ASHFOX_WORKSPACE_VERSION,
  DEFAULT_ASHFOX_SETTINGS,
  SettingsInputError,
  compileDirectoryWorkspace,
  readDirectoryWorkspace,
  resolveSettings,
  validateSettingsLayer,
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

const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-identity-')));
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

const INVALID_ROOTS: readonly unknown[] = [false, 0, '', null];
const asOverride = (value: unknown): AshfoxSettingsOverride => value as AshfoxSettingsOverride;

const expectedRootDiagnostic = (value: unknown, sourceLabel: string): SettingsInputError => {
  try {
    validateSettingsLayer(value, sourceLabel);
  } catch (error) {
    assert.ok(error instanceof SettingsInputError);
    return error;
  }
  assert.fail(`expected validateSettingsLayer to reject ${String(value)}`);
};

const assertSameSettingsError = (actual: unknown, expected: SettingsInputError): boolean => {
  assert.ok(actual instanceof SettingsInputError);
  assert.equal(actual.code, expected.code);
  assert.equal(actual.pointer, expected.pointer);
  assert.equal(actual.expected, expected.expected);
  assert.equal(actual.message, expected.message);
  return true;
};

const run = async () => {
  assert.equal(resolveSettings(undefined), DEFAULT_ASHFOX_SETTINGS);
  assert.equal(resolveSettings(undefined, undefined), DEFAULT_ASHFOX_SETTINGS);
  const empty = resolveSettings({});
  assert.deepEqual(empty, DEFAULT_ASHFOX_SETTINGS);
  assert.ok(Object.isFrozen(empty));
  const zeroLeaf = resolveSettings({ world: { aoStrength: 0 } });
  assert.equal(zeroLeaf.world.aoStrength, 0);
  assert.ok(Object.isFrozen(zeroLeaf));
  assert.equal(resolveSettings(zeroLeaf, {}).world.aoStrength, 0);
  const resetLeaf = resolveSettings(zeroLeaf, DEFAULT_ASHFOX_SETTINGS);
  assert.equal(resetLeaf.world.aoStrength, DEFAULT_ASHFOX_SETTINGS.world.aoStrength);
  assert.ok(Object.isFrozen(resetLeaf));
  for (const bad of INVALID_ROOTS) {
    const alone = expectedRootDiagnostic(bad, 'settings[0]');
    assert.throws(
      () => resolveSettings(asOverride(bad)),
      (err) => assertSameSettingsError(err, alone),
    );
    const layered = expectedRootDiagnostic(bad, 'settings[1]');
    assert.throws(
      () => resolveSettings({ world: { aoStrength: 0 } }, asOverride(bad)),
      (err) => assertSameSettingsError(err, layered),
    );
  }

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
  const configuredStructures = fixture(false, low);
  assert.deepEqual(compare(structures, low), compare(structures, high));

  const coldRejectCacheDir = path.join(directory, 'cold-reject-cache');
  const warmCacheDir = path.join(directory, 'warm-cache');
  for (const snap of [structures, configuredStructures]) {
    const firstExpected = expectedRootDiagnostic(INVALID_ROOTS[0], 'settings[1]');
    await assert.rejects(
      () =>
        checkNodeSnapshot(snap, undefined, {
          cacheDir: coldRejectCacheDir,
          settings: asOverride(INVALID_ROOTS[0]),
        }),
      (err) => assertSameSettingsError(err, firstExpected),
    );
    await assert.rejects(
      () =>
        compileNodeBundle(snap, 'settings-contract', undefined, {
          cacheDir: coldRejectCacheDir,
          settings: asOverride(INVALID_ROOTS[0]),
        }),
      (err) => assertSameSettingsError(err, firstExpected),
    );
    assert.equal(fs.existsSync(coldRejectCacheDir), false);

    const coldCheck = await checkNodeSnapshot(snap, undefined, { cacheDir: warmCacheDir });
    const warmCheck = await checkNodeSnapshot(snap, undefined, { cacheDir: warmCacheDir });
    assert.deepEqual(warmCheck, coldCheck);

    const coldBuild = await compileNodeBundle(snap, 'settings-contract', undefined, {
      cacheDir: warmCacheDir,
    });
    const warmBuild = await compileNodeBundle(snap, 'settings-contract', undefined, {
      cacheDir: warmCacheDir,
    });
    assert.equal(warmBuild.receipt.sourceHash, coldBuild.receipt.sourceHash);
    assert.equal(warmBuild.receipt.requestKey, coldBuild.receipt.requestKey);
    assert.equal(warmBuild.bundleHash, coldBuild.bundleHash);
    assert.deepEqual(warmBuild.catalog, coldBuild.catalog);

    for (const bad of INVALID_ROOTS) {
      const expected = expectedRootDiagnostic(bad, 'settings[1]');
      await assert.rejects(
        () =>
          checkNodeSnapshot(snap, undefined, {
            cacheDir: warmCacheDir,
            settings: asOverride(bad),
          }),
        (err) => assertSameSettingsError(err, expected),
      );
      await assert.rejects(
        () =>
          compileNodeBundle(snap, 'settings-contract', undefined, {
            cacheDir: warmCacheDir,
            settings: asOverride(bad),
          }),
        (err) => assertSameSettingsError(err, expected),
      );
    }
  }
};

run()
  .finally(() => fs.rmSync(directory, { recursive: true, force: true }))
  .catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });

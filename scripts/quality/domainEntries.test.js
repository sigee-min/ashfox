'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const { register } = require('../tests/tsRegister');
const {
  DOMAINS,
  DOMAIN_ENGINE_ENTRIES,
  NON_WORLD_DOMAINS,
  WORLD_COMPILER_PREFIX,
  assertDomainClosures,
  buildDomainClosures,
  assertBundleCoverage,
  resolveDomainEngineEntries,
  selectProductScope,
} = require('./productSubset');
const { repositoryFiles } = require('./oracleCacheSeed');

register();
const {
  DOMAIN_BUILD_ENTRIES,
  FULL_PUBLIC_BUILD_ENTRY,
  FULL_PUBLIC_ENGINE_ENTRY,
  resolveDomainBuildEntry,
  selectBundleBuildEntry,
} = require('@ashfox/asset-build/entries/table');

/** Verifies Phase 4 (#1232) per-domain-kind build entry selection and closure isolation. */
const checkPerDomainEntries = async (closures, fullSnap, root, checkModelWorker = true) => {
  // SSOT table selection: narrow per-kind entries for known kinds, fail-closed public index for unknown.
  assert.equal(resolveDomainBuildEntry('model'), DOMAIN_BUILD_ENTRIES.model);
  assert.equal(resolveDomainBuildEntry('world'), DOMAIN_BUILD_ENTRIES.world);
  assert.equal(resolveDomainBuildEntry('std'), DOMAIN_BUILD_ENTRIES.std);
  assert.equal(resolveDomainBuildEntry('unknown'), FULL_PUBLIC_BUILD_ENTRY);
  assert.equal(resolveDomainBuildEntry('std', {}), FULL_PUBLIC_ENGINE_ENTRY);
  assert.equal(selectBundleBuildEntry(['model']), DOMAIN_BUILD_ENTRIES.model);
  assert.equal(selectBundleBuildEntry(['sprite', 'sound']), DOMAIN_BUILD_ENTRIES.pack);
  assert.equal(selectBundleBuildEntry(['model', 'world']), DOMAIN_BUILD_ENTRIES.world);
  assert.equal(selectBundleBuildEntry(['model', 'unknown']), FULL_PUBLIC_BUILD_ENTRY);

  // Every showcase build entry in the SSOT table exposes the full oracle/worker runtime surface.
  for (const [kind, spec] of Object.entries(DOMAIN_BUILD_ENTRIES)) {
    const mod = require(spec);
    if (kind === 'std') {
      assert.equal(typeof mod.virtualLibrarySpecifierFromPath, 'function', `${spec} std exports`);
      assert.equal(typeof mod.describeVirtualModule, 'function', `${spec} std exports`);
      assert.equal(typeof mod.checkWorkspaceModularity, 'function', `${spec} std exports`);
      continue;
    }
    for (const fn of [
      'checkNodeSnapshot',
      'compileNodeBundle',
      'diskCacheBudgetBytes',
      'executeWorkerTask',
      'readSnapshot',
      'startPoolWorker',
    ]) {
      assert.equal(typeof mod[fn], 'function', `${spec} must export ${fn}`);
    }
    assert.equal(typeof mod.DISK_CACHE_TOUCH_LOG_ENV, 'string', `${spec} touch log env`);
  }

  const repoEntry = (kinds) =>
    path.relative(root, require.resolve(selectBundleBuildEntry(kinds))).replace(/\\/g, '/');
  const mixedWorker = repoEntry(['model', 'sprite', 'sound']);
  assert.ok(closures.packs.voxel_game.fileSet.has(mixedWorker));
  assert.ok(closures.packs.survival_ogg.fileSet.has(repoEntry(['sound'])));
  assert.equal(closures.packs.survival_ogg.fileSet.has(mixedWorker), false);

  // AC2(a): Changing a file under compiler/world/** selects only domains whose entry reaches it.
  const worldCompilerFiles = repositoryFiles(root).filter((file) =>
    file.startsWith(WORLD_COMPILER_PREFIX),
  );
  assert.ok(worldCompilerFiles.length > 0, 'expected compiler/world/** files in repository');
  for (const worldFile of [
    'packages/engine-core/src/compiler/world/compile.ts',
    worldCompilerFiles[0],
    worldCompilerFiles[worldCompilerFiles.length - 1],
  ]) {
    const scope = selectProductScope([worldFile], closures);
    assert.deepEqual(scope.domains, ['worlds'], `${worldFile} should select only worlds`);
    assert.deepEqual(scope.packs, [], `${worldFile} should not select any showcase packs`);
  }

  // AC2(b): Every non-world domain closure contains zero compiler/world/** files; worlds covers all.
  for (const domain of NON_WORLD_DOMAINS) {
    const hits = closures.domains[domain].files.filter((file) =>
      file.startsWith(WORLD_COMPILER_PREFIX),
    );
    assert.deepEqual(hits, [], `non-world domain "${domain}" must exclude compiler/world/**`);
  }
  for (const worldFile of worldCompilerFiles) {
    assert.ok(
      closures.domains.worlds.fileSet.has(worldFile),
      `worlds closure must contain ${worldFile}`,
    );
  }

  // AC2(c): A domain with no table entry falls back to the full public index and selects on everything.
  const partialTable = { ...DOMAIN_BUILD_ENTRIES };
  delete partialTable.model;
  const fallbackEntries = resolveDomainEngineEntries(partialTable);
  assert.deepEqual(fallbackEntries.models, ['packages/asset-build/src/index.ts']);
  const missingTableClosures = buildDomainClosures({
    root,
    snapshot: fullSnap,
    engineEntries: fallbackEntries,
  });
  assert.equal(missingTableClosures.unprovable, true);
  assert.equal(missingTableClosures.domains.models.proven, false);
  for (const probeFile of [
    'packages/engine-core/src/compiler/world/compile.ts',
    'showcase/assets/sounds/arcane_cast.ashfox',
    'README.md',
  ]) {
    assert.deepEqual(
      selectProductScope([probeFile], missingTableClosures).domains,
      [...DOMAINS],
      `missing table entry must fail closed on ${probeFile}`,
    );
  }
  const omittedEntries = { ...DOMAIN_ENGINE_ENTRIES };
  delete omittedEntries.sprites;
  const omittedClosures = buildDomainClosures({
    root,
    snapshot: fullSnap,
    engineEntries: omittedEntries,
  });
  assert.equal(omittedClosures.unprovable, true);
  assert.deepEqual(
    selectProductScope(['showcase/assets/sounds/arcane_cast.ashfox'], omittedClosures).domains,
    [...DOMAINS],
  );

  // AC3 guard: pointing a non-world domain at the full public index makes assertDomainClosures fail.
  const leakedEntries = {
    ...DOMAIN_ENGINE_ENTRIES,
    models: ['packages/asset-build/src/index.ts'],
  };
  const leakedClosures = buildDomainClosures({
    root,
    snapshot: fullSnap,
    engineEntries: leakedEntries,
  });
  assert.throws(
    () => assertDomainClosures(leakedClosures, fullSnap, leakedEntries),
    /Non-world domain "models" closure reaches world compiler/,
  );

  if (checkModelWorker) await checkParallelModelWorker(root, fullSnap, closures.domains.models);
  console.log('ashfox per-domain build entry tests ok');
};

const checkParallelModelWorker = async (root, fullSnap, modelClosure) => {
  const selected = selectBundleBuildEntry(['model']);
  const { compileNodeBundle } = require(selected);
  const { narrowSnapshotToEntries } = require('../../packages/asset-build/src/node/planLayout');
  const modelNames = ['treasure_chest', 'wall_lantern'];
  const sliced = narrowSnapshotToEntries(
    fullSnap,
    modelNames.map((name) => 'assets/models/' + name + '.ashfox'),
  );
  const config = {
    ...sliced.config,
    exports: fullSnap.config.exports.filter((entry) => modelNames.includes(entry.name)),
  };
  const snapshot = { ...sliced, config, configuration: JSON.stringify(config) };
  const esbuildModule = require.cache[require.resolve('esbuild')];
  const esbuild = esbuildModule.exports;
  const builds = [];
  const savedJobs = process.env.ASHFOX_JOBS;
  assert.ok(os.cpus().length >= 2, 'the model worker regression needs two CPUs');
  process.env.ASHFOX_JOBS = '2';
  esbuildModule.exports = {
    ...esbuild,
    buildSync(options) {
      const result = esbuild.buildSync({ ...options, metafile: true });
      builds.push({ entry: options.entryPoints[0], inputs: Object.keys(result.metafile.inputs) });
      return result;
    },
  };
  try {
    const bundle = await compileNodeBundle(snapshot, 'domain-entry-test', undefined, {
      noCache: true,
    });
    assertBundleCoverage(snapshot, bundle);
    assert.deepEqual(bundle.catalog.assets.map((asset) => asset.id).sort(), modelNames);
  } finally {
    esbuildModule.exports = esbuild;
    if (savedJobs === undefined) delete process.env.ASHFOX_JOBS;
    else process.env.ASHFOX_JOBS = savedJobs;
  }
  assert.deepEqual(
    builds.map((build) => build.entry),
    [require.resolve(selected)],
  );
  const workerFiles = builds[0].inputs.map((file) =>
    path.relative(root, path.resolve(file)).replace(/\\/g, '/'),
  );
  const projectInputs = workerFiles.filter(
    (file) => file.startsWith('packages/') && !file.includes('/node_modules/'),
  );
  assert.ok(projectInputs.includes('packages/asset-build/src/entries/model.ts'));
  assert.ok(projectInputs.includes('packages/asset-build/src/node/workerNonWorld.ts'));
  assert.ok(!projectInputs.includes('packages/asset-build/src/node/workerVfx.ts'));
  assert.ok(!projectInputs.some((file) => file.startsWith(WORLD_COMPILER_PREFIX)));
  assert.deepEqual(
    projectInputs.filter((file) => !modelClosure.fileSet.has(file)),
    [],
  );
};

if (require.main === module) {
  const root = path.resolve(__dirname, '../..');
  const { readSnapshot } = require('@ashfox/asset-build/entries/pack');
  const fullSnap = readSnapshot(path.join(root, 'showcase/.ashfoxworkspace'));
  const closures = buildDomainClosures({ root, snapshot: fullSnap });
  assertDomainClosures(closures, fullSnap);
  checkPerDomainEntries(closures, fullSnap, root).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = Object.freeze({ checkPerDomainEntries });

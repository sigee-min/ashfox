'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { register } = require('../tests/tsRegister');
const {
  DOMAINS,
  DOMAIN_ENGINE_ENTRIES,
  NON_WORLD_DOMAINS,
  WORLD_COMPILER_PREFIX,
  assertDomainClosures,
  buildDomainClosures,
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
const checkPerDomainEntries = (closures, fullSnap, root) => {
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
      'workerModulePath',
    ]) {
      assert.equal(typeof mod[fn], 'function', `${spec} must export ${fn}`);
    }
    assert.equal(typeof mod.DISK_CACHE_TOUCH_LOG_ENV, 'string', `${spec} touch log env`);
  }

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

  console.log('ashfox per-domain build entry tests ok');
};

if (require.main === module) {
  const root = path.resolve(__dirname, '../..');
  const { readSnapshot } = require('@ashfox/asset-build/entries/pack');
  const fullSnap = readSnapshot(path.join(root, 'showcase/.ashfoxworkspace'));
  const closures = buildDomainClosures({ root, snapshot: fullSnap });
  assertDomainClosures(closures, fullSnap);
  checkPerDomainEntries(closures, fullSnap, root);
}

module.exports = Object.freeze({ checkPerDomainEntries });

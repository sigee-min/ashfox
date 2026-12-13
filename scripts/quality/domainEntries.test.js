'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const { dependencyGraph, reachableFiles } = require('./moduleGraph');
const { collectAllDomains } = require('./products');
const { register } = require('../tests/tsRegister');
const {
  DOMAINS,
  DOMAIN_ENGINE_ENTRIES,
  NON_WORLD_DOMAINS,
  WORLD_COMPILER_PREFIX,
  assertDomainClosures,
  buildDomainClosures,
  narrowSnapshotToDomains,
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
} = require('@ashfox/asset-build/entries/table');

const checkTypeOnlyImports = (root) => {
  const entry = path.join(root, 'entry.ts');
  const world = path.join(root, 'world.ts');
  const value = path.join(root, 'value.ts');
  const files = [entry, world, value];
  const typeOnly = "import type { T } from './world';";
  const sources = new Map([
    [entry, typeOnly + " import './value';"],
    [world, 'export type T = string;'],
    [value, 'export const value = 1;'],
  ]);
  assert.deepEqual(
    reachableFiles(dependencyGraph(files, sources), [entry]),
    new Set([entry, value]),
  );
  const sourceGraph = dependencyGraph(files, sources, {}, [], { includeTypes: true });
  assert.ok(reachableFiles(sourceGraph, [entry]).has(world));
  sources.set(entry, typeOnly + " import './world';");
  assert.ok(reachableFiles(dependencyGraph(files, sources), [entry]).has(world));
};

/** Verifies Phase 4 (#1232) per-domain-kind build entry selection and closure isolation. */
const checkPerDomainEntries = async (closures, fullSnap, root, checkWorkers = true) => {
  checkTypeOnlyImports(root);

  // SSOT table selection: narrow per-kind entries for known kinds, fail-closed public index for unknown.
  assert.equal(resolveDomainBuildEntry('model'), DOMAIN_BUILD_ENTRIES.model);
  assert.equal(resolveDomainBuildEntry('world'), DOMAIN_BUILD_ENTRIES.world);
  assert.equal(resolveDomainBuildEntry('std'), DOMAIN_BUILD_ENTRIES.std);
  assert.equal(resolveDomainBuildEntry('unknown'), FULL_PUBLIC_BUILD_ENTRY);
  assert.equal(resolveDomainBuildEntry('std', {}), FULL_PUBLIC_ENGINE_ENTRY);
  // Showcase entries expose the oracle surface. Asset entries also serve workers.
  for (const [kind, spec] of Object.entries(DOMAIN_BUILD_ENTRIES)) {
    const mod = require(spec);
    if (kind === 'std') {
      assert.equal(typeof mod.virtualLibrarySpecifierFromPath, 'function');
      assert.equal(typeof mod.describeVirtualModule, 'function');
      assert.equal(typeof mod.checkWorkspaceModularity, 'function');
      continue;
    }
    assert.equal(typeof mod.compileNodeBundle, 'function', spec);
    assert.equal(typeof mod.readSnapshot, 'function', spec);
    assert.equal(typeof mod.diskCacheBudgetBytes, 'function', spec);
    assert.equal(typeof mod.DISK_CACHE_TOUCH_LOG_ENV, 'string', spec);
    if (kind === 'pack') {
      assert.equal(mod.executeWorkerTask, undefined);
      assert.equal(mod.startPoolWorker, undefined);
    } else {
      assert.equal(typeof mod.executeWorkerTask, 'function', spec);
      assert.equal(typeof mod.startPoolWorker, 'function', spec);
    }
  }

  for (const kind of ['model', 'sprite', 'sound', 'structure']) {
    assert.ok(closures.packs.coastal_gallery.fileSet.has(repoEntry(root, kind)));
  }
  assert.ok(closures.packs.coastal_audio.fileSet.has(repoEntry(root, 'sound')));
  assert.equal(closures.packs.coastal_audio.fileSet.has(repoEntry(root, 'model')), false);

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
    'docs/showcase/assets/sounds/evening_marsh.ashfox',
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
    selectProductScope(['docs/showcase/assets/sounds/evening_marsh.ashfox'], omittedClosures)
      .domains,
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

  if (checkWorkers) {
    await checkNarrowWorkers(fullSnap);
    await checkMixedScopeWorkers(root, fullSnap, closures);
    await checkWorldScopeWorkers(root, fullSnap);
  }
  console.log('ashfox per-domain build entry tests ok');
};

const relativeTo = (root, file) => path.relative(root, file).replace(/\\/g, '/');
const repoEntry = (root, kind) => relativeTo(root, require.resolve(resolveDomainBuildEntry(kind)));

const tinyWorldSnapshot = (fullSnap, { entries = [], trees = [], packs = [] }) => {
  const { narrowSnapshotToEntries } = require('../../packages/asset-build/src/node/planLayout');
  const { treeSource } = require('../../packages/engine-core/tests/support/stamps');
  const treeEntries = trees.map((name) => ({ name, path: 'trees/' + name + '.ashfox' }));
  const world = fullSnap.config.packages.find((pkg) => pkg.name === 'worlds');
  const worldEntry = { name: 'tiny_isle', path: 'tiny_isle.ashfox' };
  const config = {
    ...fullSnap.config,
    packages: fullSnap.config.packages.map((pkg) => {
      const added = pkg === world ? [worldEntry] : pkg.name === 'structures' ? treeEntries : [];
      if (!added.length) return pkg;
      const manifest = pkg.manifest;
      return { ...pkg, manifest: { ...manifest, entries: [...manifest.entries, ...added] } };
    }),
    exports: [
      ...fullSnap.config.exports.filter((exp) =>
        entries.includes(`${exp.entry.packageName}/${exp.name}`),
      ),
      {
        name: 'tiny_isle',
        entry: { packageName: 'worlds', entryName: 'tiny_isle' },
        format: 'glb',
        directory: 'dist/worlds/tiny_isle',
      },
    ],
    packs: fullSnap.config.packs.filter((pack) => packs.includes(pack.name)),
  };
  const worldPath = `${world.root}/${worldEntry.path}`;
  const files = [
    ...fullSnap.files,
    ...treeEntries.map(({ name, path }) => ({
      path: 'assets/structures/' + path,
      source: treeSource(name),
    })),
    {
      path: worldPath,
      source: `ashfox 1
world tiny_isle {
  ${trees.map((name) => `import "../structures/trees/${name}.ashfox" as ${name};`).join('\n  ')}
  terrain { size = 64u; chunk_size = 64u; seed = 9; }
  region isle { landform = island; at = (0, 0); radius = 28; elevation = 24; climate = temperate; }
  ${trees.map((name) => `scatter ${name}_grove { asset = ${name}; biome = any; density = 0.2; min_spacing = 6; avoid = [settlements]; }`).join('\n  ')}
}`,
    },
  ];
  // The closure proof needs every domain package before the world-only slice.
  const complete = { ...fullSnap, config, configuration: JSON.stringify(config), files };
  const sliced = narrowSnapshotToEntries(complete, [
    ...entries.map((name) => `assets/${name}.ashfox`),
    ...treeEntries.map((e) => 'assets/structures/' + e.path),
    worldPath,
  ]);
  const scoped = {
    ...sliced.config,
    exports: config.exports,
    packs: config.packs,
  };
  return {
    complete,
    rawSnapshot: { ...sliced, config: scoped, configuration: JSON.stringify(scoped) },
  };
};

const captureWorkerBundles = async (work) => {
  const esbuildModule = require.cache[require.resolve('esbuild')];
  const esbuild = esbuildModule.exports;
  const builds = new Map();
  const savedJobs = process.env.ASHFOX_JOBS;
  assert.ok(os.cpus().length >= 2, 'the parallel worker regression needs two CPUs');
  process.env.ASHFOX_JOBS = '2';
  esbuildModule.exports = {
    ...esbuild,
    buildSync(options) {
      const result = esbuild.buildSync({ ...options, metafile: true });
      builds.set(options.entryPoints[0], Object.keys(result.metafile.inputs));
      return result;
    },
  };
  try {
    await work();
    return builds;
  } finally {
    esbuildModule.exports = esbuild;
    if (savedJobs === undefined) delete process.env.ASHFOX_JOBS;
    else process.env.ASHFOX_JOBS = savedJobs;
  }
};

const offloadedBuild = () => {
  const { compileNodeBundle } = require(resolveDomainBuildEntry('pack'));
  return {
    compileNodeBundle: (snapshot, toolchain, signal, options) =>
      compileNodeBundle(snapshot, toolchain, signal, {
        ...options,
        offloadSingleTask: true,
      }),
  };
};

const checkNarrowWorkers = async (snapshot) => {
  const { createDiskCache } = require('../../packages/asset-build/src/node/diskCache');
  const { planWorkspaceExecution } = require('../../packages/asset-build/src/node/entryPlan');
  const cache = createDiskCache(snapshot.root, 'test', { noCache: true });
  const { entries } = planWorkspaceExecution(snapshot, cache);
  const kinds = ['model', 'sprite', 'structure', 'sound', 'vfx'];
  for (const kind of kinds) {
    const entry = entries.find((item) => item.kind === kind);
    const check = { kind: 'check-entry', configuration: entry.subConfigJson, files: entry.files };
    const build =
      kind === 'sound'
        ? {
            kind: 'build-sound',
            entryPath: entry.sourcePath,
            resolvedRecipe: entry.preparedSound.resolvedRecipe,
            auditTarget: null,
          }
        : { ...check, kind: `build-${kind}`, targets: [] };
    const rejected = [...kinds, 'world', 'world-chunk']
      .filter((other) => other !== kind)
      .map((other) => `build-${other}`);
    rejected.push('constructor');
    await checkWorkerDispatch(kind, [check, build], rejected);
  }
};

const startTestWorker = (spec) => {
  const { Worker } = require('node:worker_threads');
  return new Worker(
    `
    const { parentPort, workerData } = require('node:worker_threads');
    require(workerData.register);
    const post = parentPort.postMessage.bind(parentPort);
    parentPort.postMessage = (reply, transfers = []) => {
      const wavs = reply.value?.sounds?.map((sound) => sound.wav.buffer) ?? [];
      post({ ...reply, transferred: wavs.filter((b) => transfers.includes(b)).length }, transfers);
    };
    require(workerData.spec).startPoolWorker();
  `,
    { eval: true, workerData: { register: require.resolve('../tests/tsRegister'), spec } },
  );
};

const checkWorkerDispatch = async (kind, tasks, rejected) => {
  const { once } = require('node:events');
  const narrow = require(resolveDomainBuildEntry(kind));
  const full = require(DOMAIN_BUILD_ENTRIES.world);
  const worker = startTestWorker(resolveDomainBuildEntry(kind));
  let id = 0;
  const send = async (payload) => {
    worker.postMessage({ id: ++id, payload });
    const [reply] = await once(worker, 'message', { signal: AbortSignal.timeout(15000) });
    assert.equal(reply.id, id);
    return reply;
  };
  try {
    for (const unsupported of rejected) {
      const payload = { kind: unsupported };
      await assert.rejects(narrow.executeWorkerTask(payload), {
        code: 'build.worker',
        exitCode: 3,
      });
      const failure = await send(payload);
      assert.equal(failure.ok, false);
      assert.equal(failure.code, 'build.worker');
      assert.equal(failure.exitCode, 3);
    }
    for (const task of tasks) {
      const expected = await full.executeWorkerTask(task);
      assert.deepEqual(await narrow.executeWorkerTask(task), expected);
      const reply = await send(task);
      assert.equal(reply.ok, true, reply.message);
      assert.deepEqual(reply.value, structuredClone(expected));
      if (task.kind === 'build-sound') {
        assert.ok(expected.sounds.length > 0);
        assert.equal(reply.transferred, expected.sounds.length);
      } else assert.equal(reply.value.productKind, kind);
    }
  } finally {
    await worker.terminate();
  }
};

const checkMixedScopeWorkers = async (root, fullSnap, closures) => {
  const scope = selectProductScope(
    [
      'docs/showcase/assets/models/climbing_gecko.ashfox',
      'docs/showcase/assets/sounds/ferry_bell.ashfox',
      'packages/engine-core/src/compiler/world/compile.ts',
    ],
    closures,
  );
  // Use one real pack binding. It must share the same sound worker as the sounds report.
  const packs = ['coastal_audio'];
  const sounds = ['evening_marsh', 'ferry_bell', 'glass_chime', 'leaf_steps', 'wind_tunnel'];
  assert.deepEqual(scope.domains, ['models', 'sounds', 'worlds', 'packs']);
  assert.ok(scope.packs.includes(packs[0]));
  const { rawSnapshot } = tinyWorldSnapshot(fullSnap, {
    entries: [
      'models/climbing_gecko',
      'models/tideline_heron',
      ...sounds.map((name) => 'sounds/' + name),
    ],
    packs,
  });
  const builds = await captureWorkerBundles(async () => {
    const { reports } = await collectAllDomains(offloadedBuild(), null, {
      rawSnapshot,
      scope: { ...scope, packs },
      noCache: true,
    });
    assert.deepEqual(Object.keys(reports), scope.domains);
    assert.deepEqual(
      reports.models.inputs[0].assets.map((asset) => asset.id),
      ['climbing_gecko', 'tideline_heron'],
    );
    assert.deepEqual(
      reports.sounds.inputs[0].assets.map((asset) => asset.id),
      sounds,
    );
    assert.deepEqual(
      reports.worlds.inputs[0].assets.map((asset) => asset.id),
      ['tiny_isle'],
    );
    assert.deepEqual(
      reports.packs.inputs[0].assets.map((asset) => asset.id),
      packs,
    );
  });
  assert.deepEqual(
    [...builds.keys()].map((file) => relativeTo(root, file)).sort(),
    ['model', 'sound', 'world'].map((kind) => repoEntry(root, kind)).sort(),
  );
  for (const [kind, domain] of [
    ['model', 'models'],
    ['sound', 'sounds'],
    ['world', 'worlds'],
  ]) {
    const files = workerInputs(builds, root, kind);
    assert.ok(files.includes(repoEntry(root, kind)), kind);
    if (kind === 'model') {
      assert.ok(files.includes('packages/asset-build/src/node/workerNonWorld.ts'));
      assert.ok(!files.includes('packages/asset-build/src/node/workerVfx.ts'));
    }
    assert.equal(
      files.some((file) => file.startsWith(WORLD_COMPILER_PREFIX)),
      kind === 'world',
      kind,
    );
    assert.deepEqual(
      files.filter((file) => !closures.domains[domain].fileSet.has(file)),
      [],
      domain,
    );
    if (kind === 'sound') {
      assert.deepEqual(
        files.filter((file) => !closures.packs.coastal_audio.fileSet.has(file)),
        [],
        packs[0],
      );
    }
  }
};

const workerInputs = (builds, root, kind) => {
  const inputs = builds.get(path.join(root, repoEntry(root, kind)));
  assert.ok(inputs, `expected ${kind} worker to be bundled`);
  return inputs
    .map((file) => relativeTo(root, path.resolve(file)))
    .filter((file) => file.startsWith('packages/') && !file.includes('/node_modules/'));
};

const checkWorldScopeWorkers = async (root, fullSnap) => {
  const structures = ['english_oak', 'scots_pine'];
  const { complete, rawSnapshot } = tinyWorldSnapshot(fullSnap, { trees: structures });
  const closures = buildDomainClosures({ root, snapshot: complete });
  const scope = selectProductScope(
    ['packages/engine-core/src/compiler/world/compile.ts'],
    closures,
  );
  assert.deepEqual(scope.domains, ['worlds']);
  const { snapshot } = narrowSnapshotToDomains(rawSnapshot, scope.domains, scope.packs);
  const structurePackage = snapshot.config.packages.find((pkg) => pkg.name === 'structures');
  assert.deepEqual(
    structurePackage.manifest.entries.map((entry) => entry.name).sort(),
    [...structures].sort(),
  );
  const builds = await captureWorkerBundles(async () => {
    const { reports, domainMap } = await collectAllDomains(offloadedBuild(), null, {
      rawSnapshot,
      scope,
      noCache: true,
    });
    assert.deepEqual(Object.keys(reports), ['worlds']);
    assert.deepEqual([...domainMap.keys()], ['assets/tiny_isle/']);
  });
  const files = workerInputs(builds, root, 'structure');
  const structureWorker = repoEntry(root, 'structure');
  assert.ok(files.includes(structureWorker));
  assert.deepEqual(
    files.filter((file) => !closures.domains.worlds.fileSet.has(file)),
    [],
  );
  assert.ok(selectProductScope([structureWorker], closures).domains.includes('worlds'));
};

if (require.main === module) {
  const root = path.resolve(__dirname, '../..');
  const { readSnapshot } = require('@ashfox/asset-build/entries/pack');
  const fullSnap = readSnapshot(path.join(root, 'docs/showcase/.ashfoxworkspace'));
  const closures = buildDomainClosures({ root, snapshot: fullSnap });
  assertDomainClosures(closures, fullSnap);
  checkPerDomainEntries(closures, fullSnap, root).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = Object.freeze({ checkPerDomainEntries });

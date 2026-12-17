'use strict';
const assert = require('node:assert/strict');
const {
  DOMAINS,
  canonical,
  classifyReceiptFile,
  collectAllDomains,
  compareReports,
  productDigest,
  runOraclePasses,
  showcaseInputs,
} = require('./products');
const {
  DOMAIN_ENGINE_ENTRIES,
  SHOWCASE_DOMAINS,
  assertDomainClosures,
  buildDomainClosures,
  assertBundleCoverage,
  resolveDomainEngineEntries,
  WORLD_COMPILER_PREFIX,
} = require('./productSubset');
const { repositoryFiles, hashDomainClosures } = require('./oracleCacheSeed');
const { validateGlbArtifacts } = require('./gltfGate');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { zipSync } = require('fflate');
const { dependencyGraph, reachableFiles } = require('./moduleGraph');
const {
  DOMAIN_BUILD_ENTRIES,
  FULL_PUBLIC_BUILD_ENTRY,
  FULL_PUBLIC_ENGINE_ENTRY,
  resolveDomainBuildEntry,
} = require('@ashfox/asset-build/entries/table');

const report = (inputs) => ({ format: 'ashfox-product-oracle', version: 1, inputs });
const built = (input, sha) => ({ input, ok: true, files: [{ path: 'assets/a.png', sha256: sha }] });
assert.deepEqual(canonical({ b: 1, a: [new Uint8Array([1])] }), {
  a: [{ bytes: '4bf5122f344554c53bde2ebb8cd2b7e3d1600ad631c385a5d7cce23c7785459a' }],
  b: 1,
});
assert.equal(JSON.stringify(canonical({ b: 1, a: 2 })), '{"a":2,"b":1}');

for (const [left, right, expected] of [
  [[built('x', '1')], [built('x', '1')], []],
  [[built('x', '1')], [built('x', '2')], ['x: output changed (assets/a.png)']],
  [[built('x', '1')], [], ['x: missing from current build']],
  [[], [built('y', '1')], ['y: new input not in baseline']],
  [
    [{ input: 'z', ok: false, code: 'a' }],
    [{ input: 'z', ok: false, code: 'b' }],
    ['z: output changed'],
  ],
]) {
  assert.deepEqual(compareReports(report(left), report(right)), expected);
}

assert.deepEqual(showcaseInputs(), ['docs/showcase/.ashfoxworkspace']);
assert.deepEqual(DOMAINS, 'models sprites vfx sounds structures worlds packs std'.split(' '));

// Regression (#R2-22): every receipt file and product kind has exactly one domain; no default bucket.
const domainMap = new Map([
  ['assets/frost_world/', 'worlds'],
  ['assets/voxel_game/', 'packs'],
]);
assert.equal(classifyReceiptFile('assets/frost_world/chunk_0.glb', domainMap), 'worlds');
assert.equal(classifyReceiptFile('assets/voxel_game/manifest.json', domainMap), 'packs');
assert.equal(classifyReceiptFile('catalog.json', domainMap), 'structures');
assert.throws(() => classifyReceiptFile('assets/unknown/file.bin', domainMap), /cannot classify/);
const world = productDigest({
  kind: 'world',
  entry: { packageName: 'p', entryName: 'w' },
  world: { id: 'w' },
  bundle: { files: [] },
  audit: { passed: true },
});
assert.deepEqual(Object.keys(world).sort(), ['audit', 'bundle', 'entry', 'kind', 'world']);
assert.throws(
  () => productDigest({ kind: 'mystery', entry: { packageName: 'p', entryName: 'm' } }),
  /cannot digest/,
);

const fakeValidator = {
  validateBytes: async (bytes, options) => {
    const texture = await options.externalResourceFunction('tex%20a.png').catch(() => null);
    return {
      issues: {
        messages: [
          { severity: 0, code: 'E', pointer: '/x', message: 'bad' },
          { severity: 0, code: 'E', pointer: '/y', message: 'bad' },
          { severity: 2, code: 'INFO', message: 'ignored' },
          ...(texture ? [] : [{ severity: 1, code: 'IO', message: 'missing' }]),
        ],
      },
    };
  },
};

const pack = zipSync({ 'm/m.glb': new Uint8Array(1), 'm/tex a.png': new Uint8Array(1) });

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

const checkDomainEntries = (closures, root) => {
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

  for (const domain of ['models', 'sprites', 'sounds', 'structures']) {
    assert.ok(closures.packs.coastal_gallery.fileSet.has(DOMAIN_ENGINE_ENTRIES[domain][0]));
  }
  assert.ok(closures.packs.coastal_audio.fileSet.has(DOMAIN_ENGINE_ENTRIES.sounds[0]));
  assert.equal(closures.packs.coastal_audio.fileSet.has(DOMAIN_ENGINE_ENTRIES.models[0]), false);

  const worldCompilerFiles = repositoryFiles(root).filter((file) =>
    file.startsWith(WORLD_COMPILER_PREFIX),
  );
  assert.ok(worldCompilerFiles.length > 0, 'expected compiler/world/** files in repository');
  for (const worldFile of worldCompilerFiles) {
    assert.ok(
      closures.domains.worlds.fileSet.has(worldFile),
      `worlds closure must contain ${worldFile}`,
    );
  }
};

const checkJavaPack = (root, snapshot, engine) => {
  const config = structuredClone(snapshot.config);
  config.exports.push({
    name: 'tram_java',
    entry: { packageName: 'models', entryName: 'clockwork_tram' },
    format: 'java_block',
    namespace: 'ashfox',
    modelPath: 'clockwork_tram',
    directory: 'dist/java_tram',
  });
  config.packs.push({
    name: 'java_pack',
    format: 'minecraft_java',
    directory: 'dist/java_pack',
    minecraftVersion: '26.2',
    metadata: { format: 'range', description: 'fixture', minFormat: [88, 0], maxFormat: [88, 0] },
    itemDefinitions: 'modern',
    archive: true,
    icon: 'shell_badge',
    models: ['tram_java'],
    items: [{ source: 'seed_pouch', id: 'ashfox:seed_pouch', parent: 'generated' }],
    sounds: [
      {
        source: 'leaf_steps',
        id: 'ashfox:leaf_steps',
        replace: true,
        subtitle: null,
        volume: 1,
        pitch: 1,
        stream: false,
        channels: 'mono',
        variants: 'all',
      },
    ],
  });
  const configuration = JSON.stringify(config);
  const java = { ...snapshot, config: engine.readDirectoryWorkspace(configuration), configuration };
  const closures = buildDomainClosures({ root, snapshot: java });
  assertDomainClosures(closures, java);
  for (const file of 'models/clockwork_tram sprites/shell_badge sprites/seed_pouch sounds/leaf_steps'.split(
    ' ',
  ))
    assert.ok(closures.packs.java_pack.fileSet.has(`docs/showcase/assets/${file}.ashfox`), file);
};

const sound = 'leaf_steps';
const soundPath = `assets/sounds/${sound}.ashfox`;
const fixture = {
  config: {
    packages: SHOWCASE_DOMAINS.filter((name) => name !== 'packs').map((name) => ({
      name,
      root: `assets/${name}`,
      manifest: {
        entries: name === 'sounds' ? [{ name: sound, path: sound + '.ashfox' }] : [],
        modules: [],
      },
    })),
    exports: [{ name: sound, entry: { packageName: 'sounds', entryName: sound } }],
    packs: [{ name: 'audio', assets: [{ source: sound }] }],
  },
  files: [{ path: soundPath, source: 'ashfox 1\nsound leaf_steps {}' }],
};

const checkClosures = (root) => {
  const entries = Object.values(DOMAIN_ENGINE_ENTRIES)
    .flat()
    .map((file) => path.join(root, file));
  entries.push(require.resolve(FULL_PUBLIC_BUILD_ENTRY));
  const runtime = dependencyGraph(entries, new Map(entries.map((file) => [file, ''])));
  const world = WORLD_COMPILER_PREFIX + 'compile.ts';
  const repoFiles = [world, 'packages/library/std/fixture.ashfox'];
  const build = (engineEntries) =>
    buildDomainClosures({ root, snapshot: fixture, runtime, repoFiles, engineEntries });
  const check = (closures) => assertDomainClosures(closures, fixture);
  check(build());
  const partial = { ...DOMAIN_BUILD_ENTRIES };
  delete partial.model;
  const fallback = resolveDomainEngineEntries(partial);
  assert.deepEqual(fallback.models, ['packages/asset-build/src/index.ts']);
  for (const entries of [fallback, { ...DOMAIN_ENGINE_ENTRIES, sprites: [] }]) {
    assert.throws(() => check(build(entries)), /unprovable/);
  }
  const domains = { ...build().domains };
  delete domains.sounds;
  assert.throws(() => check({ ...build(), domains }), /"sounds" closure is not proven/);
  assert.throws(() => check({ ...build(), packs: {} }), /"audio" closure is not proven/);
  const source = 'docs/showcase/' + soundPath;
  for (const [group, name, file, error] of [
    ['domains', 'sounds', DOMAIN_ENGINE_ENTRIES.sounds[0], /missing engine entry/],
    ['domains', 'sounds', source, /missing entry/],
    ['domains', 'packs', source, /missing bound entry/],
    ['packs', 'audio', source, /missing bound entry/],
  ]) {
    const closures = build();
    assert.ok(closures[group][name].fileSet.delete(file));
    assert.throws(() => check(closures), error);
  }
  const closures = build();
  const models = { ...closures.domains.models, files: [world] };
  assert.throws(
    () => check({ ...closures, domains: { ...closures.domains, models } }),
    /reaches world compiler/,
  );
};

const checkDeterminism = async (engine) => {
  const assets = [
    { id: sound, kind: 'sound' },
    { id: 'audio', kind: 'pack' },
  ];
  const files = assets.map(({ id }) => ({ path: `assets/${id}/file.bin`, sha256: 'good' }));
  const bundle = { catalog: { assets }, receipt: { files }, artifacts: [] };
  assertBundleCoverage(fixture, bundle);
  for (const invalid of [
    { catalog: { assets: assets.slice(1) } },
    { catalog: { assets: [...assets, assets[0]] } },
    { receipt: { files: files.slice(1) } },
  ])
    assert.throws(
      () => assertBundleCoverage(fixture, { ...bundle, ...invalid }),
      /output coverage mismatch/,
    );
  const stdDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-std-fixture-'));
  fs.mkdirSync(path.join(stdDir, 'core'), { recursive: true });
  fs.writeFileSync(path.join(stdDir, 'core/fixture.ashfox'), 'ashfox 1\nmodule fixture {}\n');
  const runPair = (first, second) => {
    const passes = [first, second];
    const stub = {
      compileNodeBundle: async (snapshot) => {
        assert.equal(snapshot, fixture);
        return passes.shift();
      },
    };
    return runOraclePasses(stub, engine, fixture, stdDir);
  };
  const saved = process.env.ASHFOX_ORACLE_NOCACHE;
  process.env.ASHFOX_ORACLE_NOCACHE = '1';
  try {
    const { reports } = await collectAllDomains({ compileNodeBundle: async () => bundle }, engine, {
      rawSnapshot: fixture,
      stdDir,
    });
    assert.deepEqual(Object.keys(reports), DOMAINS);
    assert.deepEqual(
      reports.std.inputs[0].modules.map((m) => m.path),
      ['packages/library/std/core/fixture.ashfox'],
    );
    assert.equal(await runPair(bundle, bundle), true);
    const invalid = {
      path: 'assets/audio/invalid.glb',
      bytes: Buffer.from('{"asset":{"version":"2.0"},"scene":2}'),
    };
    assert.equal(await runPair({ ...bundle, artifacts: [invalid] }, bundle), false);
    for (const [i, { id }] of assets.entries()) {
      const changed = structuredClone(bundle);
      changed.receipt.files[i].sha256 = 'bad';
      assert.equal(await runPair(bundle, changed), false);
      const missing = { ...bundle, catalog: { assets: assets.filter((a) => a.id !== id) } };
      await assert.rejects(runPair(bundle, missing), new RegExp('output coverage mismatch.*' + id));
    }
  } finally {
    fs.rmSync(stdDir, { recursive: true, force: true });
    if (saved === undefined) delete process.env.ASHFOX_ORACLE_NOCACHE;
    else process.env.ASHFOX_ORACLE_NOCACHE = saved;
  }
};

const main = async () => {
  const rows = await validateGlbArtifacts(
    [
      { path: 'assets/m/m.glb', bytes: new Uint8Array(1) },
      { path: 'assets/m/tex a.png', bytes: new Uint8Array(1) },
      { path: 'assets/n.glb', bytes: new Uint8Array(1) },
      { path: 'packs/p.zip', bytes: pack },
    ],
    fakeValidator,
  );
  assert.deepEqual(
    rows.map((item) => [item.path, item.severity, item.code, item.count]),
    [
      ['assets/m/m.glb', 'error', 'E', 2],
      ['assets/n.glb', 'error', 'E', 2],
      ['assets/n.glb', 'warning', 'IO', 1],
      ['packs/p.zip!/m/m.glb', 'error', 'E', 2],
    ],
  );
  const build = require('@ashfox/asset-build');
  const engine = require('@ashfox/engine-core');
  const root = path.resolve(__dirname, '../..');
  const fullSnap = build.readSnapshot(path.join(root, 'docs/showcase/.ashfoxworkspace'));
  const closures = buildDomainClosures({ root, snapshot: fullSnap });
  assertDomainClosures(closures, fullSnap);

  checkDomainEntries(closures, root);
  checkClosures(root);
  checkJavaPack(root, fullSnap, engine);
  await checkDeterminism(engine);
  const unprovable = buildDomainClosures({
    root,
    snapshot: fullSnap,
    engineEntries: { ...DOMAIN_ENGINE_ENTRIES, sounds: ['packages/asset-build/src/missing.ts'] },
  });
  assert.equal(unprovable.unprovable, true);
  assert.throws(() => assertDomainClosures(unprovable, fullSnap), /unprovable/);
  const hashesA = hashDomainClosures(closures, SHOWCASE_DOMAINS, 'tc:1', root);
  assert.deepEqual(hashDomainClosures(closures, SHOWCASE_DOMAINS, 'tc:1', root), hashesA);
  const hashesB = hashDomainClosures(closures, SHOWCASE_DOMAINS, 'tc:2', root);
  assert.equal(Object.keys(hashesA).length, SHOWCASE_DOMAINS.length);
  assert.notEqual(hashesA.sounds, hashesB.sounds);
  assert.equal(new Set(Object.values(hashesA)).size, SHOWCASE_DOMAINS.length);

  require('./oracleCacheSeed.test').checkCacheIdentity(closures, unprovable, root);
  console.log('ashfox product oracle tests ok');
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

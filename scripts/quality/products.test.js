'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { zipSync } = require('fflate');
const {
  DOMAINS,
  canonical,
  classifyReceiptFile,
  collectAllDomains,
  compareReports,
  digestReports,
  productDigest,
  resolveRole,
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
const { hashDomainClosures } = require('./oracleCacheSeed');
const { validateGlbArtifacts } = require('./gltfGate');
const { dependencyGraph, reachableFiles } = require('./moduleGraph');
const {
  DOMAIN_BUILD_ENTRIES,
  FULL_PUBLIC_BUILD_ENTRY,
} = require('@ashfox/asset-build/entries/table');
const { loadLibraryCatalog } = require('../../packages/asset-build/src/node/stdlib');
const libraries = [{ name: 'std' }];
const libraryFiles = (files) => {
  const { mergeVirtualLibraryFiles } = require('@ashfox/engine-core/exports/nonWorld');
  const config = {
    libraries,
    packages: [{ name: 'project', root: '', manifest: { dependencies: [] } }],
  };
  return mergeVirtualLibraryFiles(config, files, loadLibraryCatalog(config)).files;
};

// 1. Canonical serialization, report diffing, receipt classification & digest fail-closed.
assert.equal(JSON.stringify(canonical({ b: 1, a: 2 })), '{"a":2,"b":1}');
const report = (inputs) => ({ format: 'ashfox-product-oracle', version: 1, inputs });
const built = (input, sha) => ({ input, ok: true, files: [{ path: 'assets/a.png', sha256: sha }] });
assert.deepEqual(compareReports(report([built('x', '1')]), report([built('x', '1')])), []);
assert.deepEqual(compareReports(report([built('x', '1')]), report([built('x', '2')])), [
  'x: output changed (assets/a.png)',
]);
assert.deepEqual(showcaseInputs(), ['docs/showcase/.ashfoxworkspace']);
assert.deepEqual(DOMAINS, 'models sprites vfx sounds structures worlds packs std'.split(' '));

const domainMap = new Map([['assets/frost_world/', 'worlds']]);
assert.equal(classifyReceiptFile('assets/frost_world/chunk_0.glb', domainMap), 'worlds');
assert.throws(() => classifyReceiptFile('assets/unknown/file.bin', domainMap), /cannot classify/);
assert.throws(
  () => productDigest({ kind: 'mystery', entry: { packageName: 'p', entryName: 'm' } }),
  /cannot digest/,
);

const fakeValidator = {
  validateBytes: async (_bytes, options) => {
    const texture = await options.externalResourceFunction('tex%20a.png').catch(() => null);
    return {
      issues: {
        messages: [
          { severity: 0, code: 'E', pointer: '/x', message: 'bad' },
          { severity: 2, code: 'INFO', message: 'ignored' },
          ...(texture ? [] : [{ severity: 1, code: 'IO', message: 'missing' }]),
        ],
      },
    };
  },
};

const sound = 'leaf_steps';
const soundPath = `assets/sounds/${sound}.ashfox`;
const fixture = {
  config: {
    libraries,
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
  files: libraryFiles([{ path: soundPath, source: 'ashfox 1\nsound leaf_steps {}' }]),
};

const main = async () => {
  const pack = zipSync({ 'm/m.glb': new Uint8Array(1), 'm/tex a.png': new Uint8Array(1) });
  const rows = await validateGlbArtifacts(
    [
      { path: 'assets/m/m.glb', bytes: new Uint8Array(1) },
      { path: 'assets/m/tex a.png', bytes: new Uint8Array(1) },
      { path: 'packs/p.zip', bytes: pack },
    ],
    fakeValidator,
  );
  assert.deepEqual(
    rows.map((item) => [item.path, item.severity, item.code, item.count]),
    [
      ['assets/m/m.glb', 'error', 'E', 1],
      ['packs/p.zip!/m/m.glb', 'error', 'E', 1],
    ],
  );

  const build = require('@ashfox/asset-build');
  const engine = require('@ashfox/engine-core');
  const root = path.resolve(__dirname, '../..');
  const fullSnap = build.readSnapshot(path.join(root, 'docs/showcase/.ashfoxworkspace'));
  const closures = buildDomainClosures({ root, snapshot: fullSnap });
  assertDomainClosures(closures, fullSnap);

  // Closure & domain isolation checks.
  const entries = Object.values(DOMAIN_ENGINE_ENTRIES)
    .flat()
    .map((file) => path.join(root, file));
  entries.push(require.resolve(FULL_PUBLIC_BUILD_ENTRY));
  const runtime = dependencyGraph(entries, new Map(entries.map((file) => [file, ''])));
  const world = WORLD_COMPILER_PREFIX + 'compile.ts';
  const builtClosures = buildDomainClosures({
    root,
    snapshot: fixture,
    runtime,
    repoFiles: [world, 'packages/library/std/fixture.ashfox'],
  });
  assertDomainClosures(builtClosures, fixture);
  assert.throws(
    () =>
      assertDomainClosures(
        {
          ...builtClosures,
          domains: {
            ...builtClosures.domains,
            models: { ...builtClosures.domains.models, files: [world] },
          },
        },
        fixture,
      ),
    /reaches world compiler/,
  );

  // Determinism & coverage gates.
  const assets = [
    { id: sound, kind: 'sound', metadata: {} },
    { id: 'audio', kind: 'pack', metadata: {} },
  ];
  const files = assets.map(({ id }) => ({ path: `assets/${id}/file.bin`, sha256: 'good' }));
  const bundle = {
    catalog: { assets },
    receipt: { files, sourceHash: 's'.repeat(64), catalogHash: 'c'.repeat(64) },
    artifacts: [],
  };
  assertBundleCoverage(fixture, bundle);
  assert.throws(
    () => assertBundleCoverage(fixture, { ...bundle, catalog: { assets: assets.slice(1) } }),
    /output coverage mismatch/,
  );
  const stdDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-std-fixture-'));
  fs.mkdirSync(path.join(stdDir, 'core'), { recursive: true });
  fs.writeFileSync(path.join(stdDir, 'core/fixture.ashfox'), 'ashfox 1\nmodule fixture {}\n');
  const saved = process.env.ASHFOX_ORACLE_NOCACHE;
  process.env.ASHFOX_ORACLE_NOCACHE = '1';
  try {
    const { reports } = await collectAllDomains({ compileNodeBundle: async () => bundle }, engine, {
      rawSnapshot: fixture,
      stdDir,
    });
    assert.deepEqual(Object.keys(reports), DOMAINS);
    const validDigest = digestReports(reports);
    assert.match(validDigest.digest, /^[0-9a-f]{64}$/);
    const mutate = (fn) => {
      const copy = structuredClone(reports);
      fn(copy);
      assert.throws(() => digestReports(copy));
    };
    mutate((r) => delete r.models);
    mutate((r) => (r.extra = r.models));
    mutate((r) => r.sounds.inputs[0].files.push({ ...r.sounds.inputs[0].files[0] }));
    mutate((r) => r.models.inputs[0].files.push({ ...r.sounds.inputs[0].files[0] }));
    mutate((r) => delete r.structures.inputs[0].catalogHash);
    mutate((r) => (r.models.unexpected = true));
    assert.equal(resolveRole('local'), 'local');
    assert.throws(() => resolveRole('unknown'), /Invalid ASHFOX_ORACLE_ROLE/);
    const runPair = (a, b, opts = { role: 'local', quiet: true }) => {
      const passes = [a, b];
      return runOraclePasses(
        { compileNodeBundle: async () => passes.shift() },
        engine,
        fixture,
        stdDir,
        opts,
      );
    };
    await assert.rejects(() => runPair(bundle, bundle, {}), /Invalid ASHFOX_ORACLE_ROLE/);
    assert.equal(await runPair(bundle, bundle), true);
    const changed = structuredClone(bundle);
    changed.receipt.files[0].sha256 = 'bad';
    assert.equal(await runPair(bundle, changed), false);
    const badGlb = { ...bundle, artifacts: [{ path: 'assets/m/m.glb', bytes: new Uint8Array(1) }] };
    await assert.rejects(() => runPair(badGlb, badGlb), /glTF/);
    for (const role of ['cached', 'nocache']) {
      const out = path.join(stdDir, `${role}.out`);
      const seen = [];
      const mock = {
        DISK_CACHE_TOUCH_LOG_ENV: 'ASHFOX_TOUCH_UNUSED',
        compileNodeBundle: async (_s, _t, _c, o) => (seen.push(Boolean(o?.noCache)), bundle),
      };
      const opts = { role, outputPath: out, quiet: true };
      assert.equal(await runOraclePasses(mock, engine, fixture, stdDir, opts), true);
      assert.deepEqual(seen, [true]);
      assert.equal(fs.readFileSync(out, 'utf8'), `digest=${validDigest.digest}\n`);
      const bad = { ...mock, compileNodeBundle: async () => badGlb };
      const badOpts = { role, quiet: true };
      await assert.rejects(() => runOraclePasses(bad, engine, fixture, stdDir, badOpts), /glTF/);
    }
  } finally {
    fs.rmSync(stdDir, { recursive: true, force: true });
    if (saved === undefined) delete process.env.ASHFOX_ORACLE_NOCACHE;
    else process.env.ASHFOX_ORACLE_NOCACHE = saved;
  }

  const unprovable = buildDomainClosures({
    root,
    snapshot: fullSnap,
    engineEntries: { ...DOMAIN_ENGINE_ENTRIES, sounds: ['packages/asset-build/src/missing.ts'] },
  });
  assert.throws(() => assertDomainClosures(unprovable, fullSnap), /unprovable/);
  const hashesA = hashDomainClosures(closures, SHOWCASE_DOMAINS, 'tc:1', root);
  assert.notEqual(
    hashesA.sounds,
    hashDomainClosures(closures, SHOWCASE_DOMAINS, 'tc:2', root).sounds,
  );
  const partial = { ...DOMAIN_BUILD_ENTRIES };
  delete partial.model;
  assert.deepEqual(resolveDomainEngineEntries(partial).models, [
    'packages/asset-build/src/index.ts',
  ]);
  assert.ok(typeof reachableFiles === 'function');
  require('./oracleCacheSeed.test').checkCacheIdentity(closures, unprovable, root);

  // Global worker budget (nested tiles), ASHFOX_JOBS=1 progress, and failure cancellation.
  const node = (m) => require(`../../packages/asset-build/src/node/${m}`);
  const wp = node('workerPool');
  const { executeWorkerTask } = node('workerTask');
  const { planWorkspaceExecution } = node('entryPlan');
  const savedJobs = process.env.ASHFOX_JOBS;
  try {
    const ws = (packages) => ({
      ...JSON.parse(
        '{"format":"ashfox-workspace","version":1,"name":"t","include":["assets/**/*.ashfox"],"ignore":[],"build":{"directory":"dist"},"exports":[]}',
      ),
      libraries,
      packages,
    });
    const pkg = (name, entries = [], modules = []) => ({
      name,
      root: `assets/${name}`,
      manifest: { format: 'ashfox-package', version: 1, entries, modules, dependencies: [] },
    });
    const worldFiles = {
      'assets/worlds/mini.ashfox': `ashfox 1 world mini { import "./sky.ashfox" as sky; seed = 9;
        block = 1m; terrain ground { preset = sky.land; size = (64m, 64m); }
        eye_above = 32m; travel = (64m, 64m); projection_scale = 107;
        preview gate { at = (20m, 20m, 20m); target = (0m, 8m, 0m); } }`,
      'assets/worlds/sky.ashfox': `ashfox 1 module sky { import "std/world/surface/terrain" as g;
        export terrain land { base = 7m; relief = 2m; sea = 0m; top = g.GrassTopSurface; } }`,
    };
    const worldPkg = pkg(
      'worlds',
      [{ name: 'mini', path: 'mini.ashfox' }],
      [{ subpath: './sky', path: 'sky.ashfox' }],
    );
    const cache = { enabled: false, directory: '', fingerprint: 't' };
    const wEntry = planWorkspaceExecution(
      {
        configuration: JSON.stringify(ws([worldPkg])),
        files: libraryFiles(Object.entries(worldFiles).map(([path, source]) => ({ path, source }))),
      },
      cache,
    ).entries[0];
    const worldTask = {
      kind: 'build-world',
      configuration: wEntry.subConfigJson,
      files: wEntry.files,
      entry: wEntry.entry,
      entryPath: wEntry.sourcePath,
      targets: [{ name: 'mini', format: 'glb' }],
      cache,
    };
    const soundSrc = fs.readFileSync(path.join(root, 'docs/showcase', soundPath), 'utf8');
    const soundTask = {
      kind: 'check-entry',
      configuration: JSON.stringify(
        ws([pkg('sounds', [{ name: sound, path: `${sound}.ashfox` }])]),
      ),
      files: libraryFiles([{ path: soundPath, source: soundSrc }]),
    };
    for (const jobs of ['2', '1']) {
      process.env.ASHFOX_JOBS = jobs;
      const pool = wp.createWorkerPool(wp.getPoolWorkerPath(), 4, undefined, Number(jobs));
      pool.resetPeakWorkers();
      const { Worker } = require('node:worker_threads');
      const send = Worker.prototype.postMessage;
      const siblings = new Set();
      const nested = new Set();
      const worldRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-products-'));
      Worker.prototype.postMessage = function (message, ...args) {
        const kind = message.payload?.kind;
        if (kind === 'check-entry') siblings.add(this);
        if (siblings.has(this)) nested.add(kind);
        return send.call(this, message, ...args);
      };
      try {
        const [, checked] = await pool.run(
          [{ ...worldTask, root: worldRoot }, soundTask],
          executeWorkerTask,
        );
        assert.equal(checked.productKind, 'sound');
        if (jobs === '2') {
          assert.ok(nested.has('build-regional-tile'));
          assert.ok(nested.has('check-regional-ground'));
          const reused = pool.run([soundTask, soundTask], executeWorkerTask);
          const [sibling] = siblings;
          void sibling.terminate();
          await assert.rejects(reused, /Pool worker exited/);
        }
        assert.ok(fs.statSync(path.join(worldRoot, 'current.json')).isFile());
      } finally {
        Worker.prototype.postMessage = send;
        await pool.close().finally(() => fs.rmSync(worldRoot, { recursive: true, force: true }));
      }
      assert.ok(pool.readPeakWorkers() <= Number(jobs), `peak exceeded ASHFOX_JOBS=${jobs}`);
    }
    const failPool = wp.createWorkerPool(wp.getPoolWorkerPath(), 1, undefined, 1, true);
    try {
      const badStr =
        'ashfox 1\nstructure bad{size=(5b,4b,5b);palette{s=no_block;}box{from=(0b,0b,0b);to=(1b,1b,1b);block=s;}}';
      const badTask = {
        kind: 'check-entry',
        configuration: JSON.stringify(
          ws([pkg('structures', [{ name: 'bad', path: 'bad.ashfox' }])]),
        ),
        files: libraryFiles([{ path: 'assets/structures/bad.ashfox', source: badStr }]),
      };
      process.env.ASHFOX_JOBS = '2';
      const ordered = wp.createWorkerPool(wp.getPoolWorkerPath(), 2);
      try {
        const later = { ...badTask, configuration: 'invalid' };
        await assert.rejects(ordered.run([badTask, later], executeWorkerTask), /no_block/);
      } finally {
        await ordered.close();
      }
      for (const res of await Promise.allSettled([
        failPool.run([badTask], executeWorkerTask),
        failPool.run([soundTask], executeWorkerTask),
      ])) {
        assert.equal(res.status, 'rejected');
        assert.match(res.reason.message, /no_block.*not in the structure block catalog/);
      }
    } finally {
      await failPool.close();
    }
  } finally {
    if (savedJobs === undefined) delete process.env.ASHFOX_JOBS;
    else process.env.ASHFOX_JOBS = savedJobs;
  }
  console.log('ashfox product oracle tests ok');
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

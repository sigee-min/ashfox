'use strict';
const assert = require('node:assert/strict');
const {
  DOMAINS,
  canonical,
  classifyReceiptFile,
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
  narrowSnapshotToDomains,
  selectProductScope,
} = require('./productSubset');
const {
  formatDomainSummary,
  hashDomainClosures,
  parseChangedFilesEnv,
} = require('./oracleCacheSeed');
const {
  KNOWN_ISSUES,
  formatGateReport,
  gateIssues,
  listGlbPaths,
  selectGlbShard,
  validateGlbArtifacts,
} = require('./gltfGate');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { zipSync } = require('fflate');
const { register } = require('../tests/tsRegister');
const { checkPerDomainEntries } = require('./domainEntries.test');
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
assert.equal(classifyReceiptFile('assets/voxel_game/assets.json', domainMap), 'packs');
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

const known = [{ path: 'a.glb', code: 'K', count: 2, finding: 'f-1' }];
const row = (file, code, count = 1) => ({ path: file, code, severity: 'error', count, sample: '' });
assert.deepEqual(gateIssues([row('a.glb', 'K', 2)], known), { failures: [], stale: [] });
assert.deepEqual(gateIssues([row('b.glb', 'K')], known).failures, [row('b.glb', 'K')]);
assert.deepEqual(gateIssues([], known).stale, [{ ...known[0], observed: 0 }]);
assert.match(
  formatGateReport(gateIssues([row('a.glb', 'K', 9)], known))[0],
  /x2, observed x9; .*grew/,
);
assert.match(formatGateReport(gateIssues([], known))[0], /\(finding f-1\).*tighten or remove/);
assert.ok(KNOWN_ISSUES.every((item) => item.count > 0 && typeof item.finding === 'string'));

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

const checkClosedWorkspace = (snapshot) => {
  const extra = { path: 'assets/sounds/unused.ashfox', source: 'ashfox 1\nmodule unused {}\n' };
  const undeclared = { ...snapshot, files: [...snapshot.files, extra] };
  assert.throws(() => narrowSnapshotToDomains(undeclared, ['sounds'], []), {
    code: 'source.invalid',
  });
  const config = structuredClone(snapshot.config);
  config.packages
    .find((pkg) => pkg.name === 'sounds')
    .manifest.modules.push({ subpath: './unused', path: 'unused.ashfox' });
  const unused = { ...undeclared, config, configuration: JSON.stringify(config) };
  assert.throws(() => narrowSnapshotToDomains(unused, ['sounds'], []), {
    code: 'source.unused',
    message:
      'Workspace source "assets/sounds/unused.ashfox" is not reachable from any declared entry',
  });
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
    assert.ok(
      selectProductScope([`docs/showcase/assets/${file}.ashfox`], closures).packs.includes(
        'java_pack',
      ),
      file,
    );
  const sliced = narrowSnapshotToDomains(java, ['packs'], ['java_pack']).snapshot.config;
  assert.deepEqual(
    sliced.packs.map((p) => p.name),
    ['java_pack'],
  );
  const exportNames = new Set(sliced.exports.map((exp) => exp.name));
  for (const name of ['tram_java', 'shell_badge', 'seed_pouch', 'leaf_steps'])
    assert.ok(exportNames.has(name), name);
};

const checkDeterminism = async (build, engine, snapshot, closures, chimeScope) => {
  const names = ['glass_chime', 'ferry_bell', 'leaf_steps'];
  const slim = build.narrowSnapshotToEntries(
    snapshot,
    names.map((name) => `assets/sounds/${name}.ashfox`),
  );
  const pack = snapshot.config.packs.find((p) => p.name === 'voxel_game');
  const config = {
    ...slim.config,
    exports: snapshot.config.exports.filter((exp) => names.includes(exp.name)),
    packs: [{ ...pack, assets: pack.assets.filter((asset) => asset.source === 'glass_chime') }],
  };
  const fixture = { ...slim, config, configuration: JSON.stringify(config) };
  const stdDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-std-fixture-'));
  fs.mkdirSync(path.join(stdDir, 'core'), { recursive: true });
  fs.writeFileSync(path.join(stdDir, 'core/fixture.ashfox'), 'ashfox 1\nmodule fixture {}\n');
  const options = { glb: false, determinism: true, stdDir };
  const seenStd = [];
  const spyEngine = {
    ...engine,
    virtualLibrarySpecifierFromPath: (p) => (
      seenStd.push(p),
      engine.virtualLibrarySpecifierFromPath(p)
    ),
  };
  const runPair = (first, second, runScope, onSnap) => {
    let i = 0;
    const stub = { compileNodeBundle: async (snap) => (onSnap?.(snap), i++ ? second : first) };
    return runOraclePasses(stub, spyEngine, fixture, runScope, options);
  };
  const mutateFile = (pass, id) => {
    const copy = structuredClone(pass);
    copy.receipt.files.find((file) => file.path.startsWith(`assets/${id}/`)).sha256 = 'bad';
    return copy;
  };
  const dropAsset = (pass, id) => {
    const copy = structuredClone(pass);
    copy.catalog.assets = copy.catalog.assets.filter((asset) => asset.id !== id);
    return copy;
  };
  const saved = [
    ['ASHFOX_ORACLE_NOCACHE', process.env.ASHFOX_ORACLE_NOCACHE],
    ['ASHFOX_CI_EVENT', process.env.ASHFOX_CI_EVENT],
  ];
  process.env.ASHFOX_ORACLE_NOCACHE = '1';
  try {
    // Scoped PR run checks every asset in affected domains and packs without touching live std.
    process.env.ASHFOX_CI_EVENT = 'pull_request';
    const passes = [];
    const realBuild = {
      compileNodeBundle: async (...args) => {
        const result = await build.compileNodeBundle(...args);
        passes.push(result);
        return result;
      },
    };
    assert.equal(await runOraclePasses(realBuild, spyEngine, fixture, chimeScope, options), true);
    assert.deepEqual(seenStd, []);
    assert.equal(passes.length, 2);
    for (const pass of passes) {
      assert.deepEqual(
        pass.catalog.assets.map((asset) => asset.id).sort(),
        [...names, 'voxel_game'].sort(),
      );
      for (const name of ['glass_chime', 'leaf_steps', 'voxel_game'])
        assert.ok(pass.receipt.files.some((file) => file.path.startsWith(`assets/${name}/`)));
    }
    for (const id of ['glass_chime', 'leaf_steps', 'voxel_game'])
      assert.equal(await runPair(passes[0], mutateFile(passes[1], id), chimeScope), false);
    await assert.rejects(
      runPair(passes[0], dropAsset(passes[1], 'voxel_game'), chimeScope),
      /output coverage mismatch.*voxel_game/,
    );

    // Full-scope run checks pass-2 non-preferred coverage using the self-contained std fixture.
    process.env.ASHFOX_CI_EVENT = 'push';
    const mainEnv = {
      ASHFOX_CI_EVENT: 'push',
      ASHFOX_CI_CHANGED_FILES: '["docs/showcase/assets/sounds/ferry_bell.ashfox"]',
    };
    const mainScope = selectProductScope(parseChangedFilesEnv(mainEnv), closures);
    assert.equal(selectProductScope(parseChangedFilesEnv({}), closures).reason, 'full-scope');
    assert.equal(mainScope.reason, 'full-scope');
    assert.deepEqual(mainScope.domains, [...DOMAINS]);
    const mainSnaps = [];
    const okMain = await runPair(passes[0], passes[1], mainScope, (snap) => mainSnaps.push(snap));
    assert.equal(okMain, true);
    assert.equal(mainSnaps.length, 2);
    assert.deepEqual([...new Set(seenStd)], ['packages/library/std/core/fixture.ashfox']);
    const pass2Entries = mainSnaps[1].config.packages[0].manifest.entries.map((e) => e.name).sort();
    assert.deepEqual(pass2Entries, [...names].sort());
    assert.equal(await runPair(passes[0], mutateFile(passes[1], 'leaf_steps'), mainScope), false);
    await assert.rejects(
      runPair(passes[0], dropAsset(passes[1], 'leaf_steps'), mainScope),
      /output coverage mismatch.*leaf_steps/,
    );
  } finally {
    fs.rmSync(stdDir, { recursive: true, force: true });
    for (const [key, value] of saved)
      value === undefined ? delete process.env[key] : (process.env[key] = value);
  }
};

const runScopedDomainCases = (activeDomains, cases) => {
  const active = new Set(activeDomains);
  return Object.entries(cases)
    .filter(([domain]) => active.has(domain))
    .map(([domain, run]) => (run(), domain));
};

const DOMAIN_CASE_SPECS = [
  ['worlds', ['lantern_harbor', 'floating_orchard'], false, 'packages/library/std/core/look/presets.ashfox'],
  ['sounds', ['ferry_bell', 'leaf_steps'], true, null],
  ['sprites', ['shell_badge'], true, null],
  ['vfx', ['spore_bloom'], true, null],
  ['structures', ['kiln_hall'], false, null],
];

const perDomainCases = (fullSnap) => {
  const checkDomain = (domain, expected, exact, dependency) => {
    const res = narrowSnapshotToDomains(fullSnap, [domain], []);
    assert.equal(res.narrowed, true);
    const pkgNames = res.snapshot.config.packages.map((p) => p.name);
    if (exact) assert.deepEqual(pkgNames, [domain]);
    const pkg = res.snapshot.config.packages.find((p) => p.name === domain);
    const names = pkg.manifest.entries.map((e) => e.name);
    for (const entry of expected) assert.ok(names.includes(entry), `${domain}:${entry}`);
    assert.deepEqual(res.snapshot.config.packs, []);
    if (!dependency) return;
    const orig = fullSnap.files.find((f) => f.path === dependency);
    assert.ok(orig, dependency);
    assert.equal(
      res.snapshot.files.find((f) => f.path === dependency),
      orig,
    );
  };
  return {
    ...Object.fromEntries(
      DOMAIN_CASE_SPECS.map(([domain, expected, exact, dependency]) => [
        domain,
        () => checkDomain(domain, expected, exact, dependency),
      ]),
    ),
    models: () => {
      const finish = 'assets/models/finishes/clockwork_tram.ashfox';
      checkDomain('models', ['clockwork_tram'], false, finish);
      const files = fullSnap.files.map((file) =>
        file.path === 'assets/models/clockwork_tram.ashfox'
          ? { ...file, source: file.source.replace('./finishes/clockwork_tram', './missing') }
          : file,
      );
      assert.throws(() => narrowSnapshotToDomains({ ...fullSnap, files }, ['models'], []), {
        code: 'source.import',
        message:
          /^Unresolved import "\.\/missing\.ashfox" from "assets\/models\/clockwork_tram\.ashfox"$/,
      });
    },
    packs: () => {
      const { packs } = narrowSnapshotToDomains(fullSnap, ['sounds', 'packs'], ['coastal_audio'])
        .snapshot.config;
      assert.deepEqual(
        packs.map((p) => p.name),
        ['coastal_audio'],
      );
    },
    std: () => assert.equal(narrowSnapshotToDomains(fullSnap, ['std'], []).snapshot, null),
  };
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
  assert.deepEqual(listGlbPaths([{ path: 'packs/p.zip', bytes: pack }]), ['packs/p.zip!/m/m.glb']);
  register();
  const build = require('@ashfox/asset-build');
  const engine = require('@ashfox/engine-core');
  const root = path.resolve(__dirname, '../..');
  const fullSnap = build.readSnapshot(path.join(root, 'docs/showcase/.ashfoxworkspace'));
  const closures = buildDomainClosures({ root, snapshot: fullSnap });
  assertDomainClosures(closures, fullSnap);

  // AC1: Per-domain input closure and scope selection (hard-cut #1081).
  const scopeOf = (files) => selectProductScope(files, closures);
  const sounds = fullSnap.config.packages.find((p) => p.name === 'sounds');
  for (const { name, path } of sounds.manifest.entries) {
    const scope = scopeOf([`docs/showcase/${sounds.root}/${path}`]);
    const bound = fullSnap.config.packs.filter((p) => p.assets.some((a) => a.source === name));
    assert.deepEqual(scope.domains, ['sounds', 'packs'], name);
    assert.deepEqual(scope.packs, bound.map((p) => p.name).sort(), name);
  }
  // Every showcase sound is packed. Keep one singly bound and one unbound for scope probes.
  const config = structuredClone(fullSnap.config);
  for (const pack of config.packs)
    if (pack.name !== 'voxel_game')
      pack.assets = pack.assets.filter((a) => !['glass_chime', 'leaf_steps'].includes(a.source));
  const snapshot = { ...fullSnap, config, configuration: JSON.stringify(config) };
  const probes = buildDomainClosures({ root, snapshot });
  const probeScope = (id) => selectProductScope([`docs/showcase/assets/sounds/${id}.ashfox`], probes);
  const chimeScope = probeScope('glass_chime');
  assert.deepEqual([chimeScope.domains, chimeScope.packs], [['sounds', 'packs'], ['voxel_game']]);
  const unboundScope = probeScope('leaf_steps');
  assert.deepEqual([unboundScope.domains, unboundScope.packs], [['sounds'], []]);
  // #1313 shares the std look resolver across models, structures, and worlds.
  const lookScope = scopeOf(['packages/library/std/core/look/presets.ashfox']);
  assert.deepEqual(lookScope.domains, ['models', 'structures', 'worlds', 'packs', 'std']);
  const theme = 'packages/library/std/core/theme/medieval_kingdom.ashfox';
  assert.deepEqual(scopeOf([theme]).domains, ['std']);
  assert.deepEqual(scopeOf(['packages/engine-core/src/compiler/world/compile.ts']).domains, [
    'worlds',
  ]);
  for (const fullFile of [
    'packages/library/sdk/spec/adoption.json',
    'packages/library/sdk/spec/worldManifest.ts',
    'packages/internal-contracts/src/index.js',
    'packages/asset-build/package.json',
    'unknown-product-input.toml',
  ])
    assert.deepEqual(scopeOf([fullFile]).domains, [...DOMAINS], fullFile);
  assert.deepEqual(scopeOf(null).domains, [...DOMAINS]);
  const unprovable = buildDomainClosures({
    root,
    snapshot: fullSnap,
    engineEntries: { ...DOMAIN_ENGINE_ENTRIES, sounds: ['packages/asset-build/src/missing.ts'] },
  });
  assert.equal(unprovable.unprovable, true);
  assert.deepEqual(
    selectProductScope(['docs/showcase/assets/sounds/leaf_steps.ashfox'], unprovable).domains,
    [...DOMAINS],
  );
  assert.deepEqual(scopeOf(['README.md']).domains, []);
  checkClosedWorkspace(fullSnap);
  checkJavaPack(root, fullSnap, engine);
  const activeScope = selectProductScope(parseChangedFilesEnv(process.env), closures);
  await checkPerDomainEntries(closures, fullSnap, root, activeScope.domains.includes('models'));
  await checkDeterminism(build, engine, snapshot, probes, chimeScope);

  // AC2: Dropping a domain entry point from its closure fails the guard test.
  const dropFile = (group, key, target) => {
    const entry = closures[group][key];
    const fileSet = new Set(entry.fileSet);
    assert.ok(fileSet.delete(target), target);
    return { ...closures, [group]: { ...closures[group], [key]: { ...entry, fileSet } } };
  };
  const badDomain = dropFile('domains', 'sounds', DOMAIN_ENGINE_ENTRIES.sounds[0]);
  const badPack = dropFile('packs', 'coastal_audio', 'docs/showcase/assets/sounds/ferry_bell.ashfox');
  assert.throws(
    () => assertDomainClosures(badDomain, fullSnap),
    /Domain "sounds" closure is missing engine entry/,
  );
  assert.throws(
    () => assertDomainClosures(badPack, fullSnap),
    /Pack "coastal_audio" closure is missing bound entry/,
  );

  // Summary formatting, per-domain cache hashes, and scoped per-domain showcase checks.
  const scopeLog = formatDomainSummary(unboundScope, DOMAINS).line;
  assert.match(scopeLog, /affected: sounds; .*unchanged \(closure\)/);
  const hashesA = hashDomainClosures(closures, SHOWCASE_DOMAINS, 'tc:1', root);
  const hashesB = hashDomainClosures(closures, SHOWCASE_DOMAINS, 'tc:2', root);
  assert.equal(Object.keys(hashesA).length, SHOWCASE_DOMAINS.length);
  assert.notEqual(hashesA.sounds, hashesB.sounds);
  assert.equal(new Set(Object.values(hashesA)).size, SHOWCASE_DOMAINS.length);

  // Scoped PR runs execute only affected per-domain cases while keeping shared tests above.
  const skipped = [];
  const probe = Object.fromEntries(
    ['worlds', 'sounds', 'sprites', 'vfx', 'packs'].map((d) => [
      d,
      d === 'sounds' ? () => {} : () => skipped.push(d),
    ]),
  );
  assert.deepEqual(runScopedDomainCases(unboundScope.domains, probe), ['sounds']);
  assert.deepEqual(skipped, []);
  const ranDomains = runScopedDomainCases(activeScope.domains, perDomainCases(fullSnap));
  assert.deepEqual([...ranDomains].sort(), [...activeScope.domains].sort());
  // CI GLB shards partition every GLB exactly once; an unsharded run selects all of them.
  const shardPaths = ['b.glb', 'a.glb', 'pack.zip!/c.glb', 'd.glb', 'e.glb', 'a.glb'];
  const unique = [...new Set(shardPaths)].sort();
  const owned = [1, 2, 3, 4, 5, 6, 7, 8].flatMap((index) => [
    ...selectGlbShard(shardPaths, { index, total: 8 }),
  ]);
  assert.deepEqual([...owned].sort(), unique);
  assert.equal(new Set(owned).size, owned.length);
  assert.deepEqual([...selectGlbShard(shardPaths, null)].sort(), unique);
  assert.equal(selectGlbShard(shardPaths, { index: 2, total: 2 }).size, 2);
  console.log('ashfox product oracle tests ok');
  require('./oracleCacheSeed.test').checkCacheIdentity(closures, unprovable, root);
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

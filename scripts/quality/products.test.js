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

assert.deepEqual(showcaseInputs(), ['showcase/.ashfoxworkspace']);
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
  const extra = {
    ...snapshot.files.find((f) => f.path === 'assets/sounds/arcane_cast.ashfox'),
    path: 'assets/sounds/unused.ashfox',
  };
  const undeclared = { ...snapshot, files: [...snapshot.files, extra] };
  assert.throws(() => narrowSnapshotToDomains(undeclared, ['sounds'], []), {
    code: 'source.invalid',
  });
  const config = structuredClone(snapshot.config);
  config.packages
    .find((pkg) => pkg.name === 'sounds')
    .manifest.modules.push({ subpath: './unused', path: 'unused.ashfox' });
  const moduleSource = snapshot.files
    .find((f) => f.path === 'library/std/sound/combat/blade.ashfox')
    .source.replace('module blade', 'module unused');
  const unused = {
    ...undeclared,
    files: [...snapshot.files, { ...extra, source: moduleSource }],
    config,
    configuration: JSON.stringify(config),
  };
  assert.throws(() => narrowSnapshotToDomains(unused, ['sounds'], []), {
    code: 'source.unused',
    message:
      'Workspace source "assets/sounds/unused.ashfox" is not reachable from any declared entry',
  });
};

const checkJavaPack = (root, snapshot, engine) => {
  const config = structuredClone(snapshot.config);
  config.exports.push({
    name: 'lantern_java',
    entry: { packageName: 'models', entryName: 'wall_lantern' },
    format: 'java_block',
    namespace: 'ashfox',
    modelPath: 'wall_lantern',
    directory: 'dist/java_lantern',
  });
  config.packs.push({
    name: 'java_pack',
    format: 'minecraft_java',
    directory: 'dist/java_pack',
    minecraftVersion: '26.2',
    metadata: { format: 'range', description: 'fixture', minFormat: [88, 0], maxFormat: [88, 0] },
    itemDefinitions: 'modern',
    archive: true,
    icon: 'iron_sword',
    models: ['lantern_java'],
    items: [{ source: 'ruby_potion', id: 'ashfox:ruby_potion', parent: 'generated' }],
    sounds: [
      {
        source: 'arcane_cast',
        id: 'ashfox:arcane_cast',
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
  for (const file of 'models/wall_lantern sprites/iron_sword sprites/ruby_potion sounds/arcane_cast'.split(
    ' ',
  ))
    assert.ok(
      selectProductScope([`showcase/assets/${file}.ashfox`], closures).packs.includes('java_pack'),
      file,
    );
  const sliced = narrowSnapshotToDomains(java, ['packs'], ['java_pack']).snapshot.config;
  const packNames = sliced.packs.map((p) => p.name);
  assert.deepEqual(packNames, ['java_pack']);
  const exportNames = new Set(sliced.exports.map((exp) => exp.name));
  for (const name of ['lantern_java', 'iron_sword', 'ruby_potion', 'arcane_cast'])
    assert.ok(exportNames.has(name), name);
};

const checkDeterminism = async (build, engine, snapshot, closures, slashScope) => {
  const names = ['sword_slash', 'storm', 'arcane_cast'];
  const slim = build.narrowSnapshotToEntries(
    snapshot,
    names.map((name) => `assets/sounds/${name}.ashfox`),
  );
  const pack = snapshot.config.packs.find((p) => p.name === 'voxel_game');
  const config = {
    ...slim.config,
    exports: snapshot.config.exports.filter((exp) => names.includes(exp.name)),
    packs: [{ ...pack, assets: pack.assets.filter((asset) => asset.source === 'sword_slash') }],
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
    assert.equal(await runOraclePasses(realBuild, spyEngine, fixture, slashScope, options), true);
    assert.deepEqual(seenStd, []);
    assert.equal(passes.length, 2);
    for (const pass of passes) {
      assert.deepEqual(
        pass.catalog.assets.map((asset) => asset.id).sort(),
        [...names, 'voxel_game'].sort(),
      );
      for (const name of ['sword_slash', 'arcane_cast', 'voxel_game'])
        assert.ok(pass.receipt.files.some((file) => file.path.startsWith(`assets/${name}/`)));
    }
    for (const id of ['sword_slash', 'arcane_cast', 'voxel_game'])
      assert.equal(await runPair(passes[0], mutateFile(passes[1], id), slashScope), false);
    await assert.rejects(
      runPair(passes[0], dropAsset(passes[1], 'voxel_game'), slashScope),
      /output coverage mismatch.*voxel_game/,
    );

    // Full-scope run checks pass-2 non-preferred coverage using the self-contained std fixture.
    process.env.ASHFOX_CI_EVENT = 'push';
    const mainEnv = {
      ASHFOX_CI_EVENT: 'push',
      ASHFOX_CI_CHANGED_FILES: '["showcase/assets/sounds/storm.ashfox"]',
    };
    const mainScope = selectProductScope(parseChangedFilesEnv(mainEnv), closures);
    assert.equal(selectProductScope(parseChangedFilesEnv({}), closures).reason, 'full-scope');
    assert.equal(mainScope.reason, 'full-scope');
    assert.deepEqual(mainScope.domains, [...DOMAINS]);
    const mainSnaps = [];
    const okMain = await runPair(passes[0], passes[1], mainScope, (snap) => mainSnaps.push(snap));
    assert.equal(okMain, true);
    assert.equal(mainSnaps.length, 2);
    assert.deepEqual([...new Set(seenStd)], ['library/std/core/fixture.ashfox']);
    const pass2Entries = mainSnaps[1].config.packages[0].manifest.entries.map((e) => e.name).sort();
    assert.deepEqual(pass2Entries, [...names].sort());
    assert.equal(await runPair(passes[0], mutateFile(passes[1], 'arcane_cast'), mainScope), false);
    await assert.rejects(
      runPair(passes[0], dropAsset(passes[1], 'arcane_cast'), mainScope),
      /output coverage mismatch.*arcane_cast/,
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
  ['worlds', ['metro_crossing', 'thornhold_basin'], false, 'library/std/core/look/presets.ashfox'],
  ['sounds', ['storm', 'arcane_cast'], true, null],
  ['sprites', ['iron_sword'], true, null],
  ['vfx', ['flame_cleave'], true, null],
  ['structures', ['tavern'], false, null],
];

const perDomainCases = (fullSnap) => {
  const checkDomain = (domain, expected, exact, stdFile) => {
    const res = narrowSnapshotToDomains(fullSnap, [domain], []);
    assert.equal(res.narrowed, true);
    const pkgNames = res.snapshot.config.packages.map((p) => p.name);
    if (exact) assert.deepEqual(pkgNames, [domain]);
    const pkg = res.snapshot.config.packages.find((p) => p.name === domain);
    const names = pkg.manifest.entries.map((e) => e.name);
    for (const entry of expected) assert.ok(names.includes(entry), `${domain}:${entry}`);
    assert.deepEqual(res.snapshot.config.packs, []);
    if (!stdFile) return;
    const orig = fullSnap.files.find((f) => f.path === stdFile);
    assert.ok(orig, stdFile);
    assert.equal(
      res.snapshot.files.find((f) => f.path === stdFile),
      orig,
    );
  };
  return {
    ...Object.fromEntries(
      DOMAIN_CASE_SPECS.map(([domain, expected, exact, stdFile]) => [
        domain,
        () => checkDomain(domain, expected, exact, stdFile),
      ]),
    ),
    models: () => {
      checkDomain('models', ['goblin_raider'], false, 'library/std/model/rig/biped.ashfox');
      const dropped = fullSnap.files.filter((f) => f.path !== 'library/std/model/rig/biped.ashfox');
      assert.throws(
        () => narrowSnapshotToDomains({ ...fullSnap, files: dropped }, ['models'], []),
        {
          code: 'source.import',
          message:
            /^Unresolved import "std\/model\/rig\/biped" from "assets\/models\/[^"]+\.ashfox"$/,
        },
      );
    },
    packs: () => {
      const { packs } = narrowSnapshotToDomains(fullSnap, ['sounds', 'packs'], ['survival_ogg'])
        .snapshot.config;
      assert.deepEqual(
        packs.map((p) => p.name),
        ['survival_ogg'],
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
  const { readSnapshot } = build;
  const root = path.resolve(__dirname, '../..');
  const fullSnap = readSnapshot(path.join(root, 'showcase/.ashfoxworkspace'));
  const closures = buildDomainClosures({ root, snapshot: fullSnap });
  assertDomainClosures(closures, fullSnap);

  // AC1: Per-domain input closure and scope selection (hard-cut #1081).
  const scopeOf = (files) => selectProductScope(files, closures);
  const stormScope = scopeOf(['showcase/assets/sounds/storm.ashfox']);
  assert.deepEqual(stormScope.domains, ['sounds', 'packs']);
  assert.deepEqual(stormScope.packs, ['survival_ogg', 'voxel_game']);
  const slashScope = scopeOf(['showcase/assets/sounds/sword_slash.ashfox']);
  assert.deepEqual([slashScope.domains, slashScope.packs], [['sounds', 'packs'], ['voxel_game']]);
  const unboundScope = scopeOf(['showcase/assets/sounds/arcane_cast.ashfox']);
  assert.deepEqual([unboundScope.domains, unboundScope.packs], [['sounds'], []]);
  // #1313 shares the std look resolver across models, structures, and worlds.
  const lookScope = scopeOf(['library/std/core/look/presets.ashfox']);
  assert.deepEqual(lookScope.domains, ['models', 'structures', 'worlds', 'packs', 'std']);
  const themeScope = scopeOf(['library/std/core/theme/medieval_kingdom.ashfox']);
  assert.deepEqual(themeScope.domains, ['sounds', 'std']);
  assert.deepEqual(scopeOf(['packages/engine-core/src/compiler/world/compile.ts']).domains, [
    'worlds',
  ]);
  for (const fullFile of [
    'library/sdk/spec/adoption.json',
    'library/sdk/spec/worldManifest.ts',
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
    selectProductScope(['showcase/assets/sounds/arcane_cast.ashfox'], unprovable).domains,
    [...DOMAINS],
  );
  assert.deepEqual(scopeOf(['README.md']).domains, []);
  checkClosedWorkspace(fullSnap);
  checkJavaPack(root, fullSnap, engine);
  const activeScope = selectProductScope(parseChangedFilesEnv(process.env), closures);
  await checkPerDomainEntries(closures, fullSnap, root, activeScope.domains.includes('models'));
  await checkDeterminism(build, engine, fullSnap, closures, slashScope);

  // AC2: Dropping a domain entry point from its closure fails the guard test.
  const dropFile = (group, key, target) => ({
    ...closures,
    [group]: {
      ...closures[group],
      [key]: {
        ...closures[group][key],
        fileSet: new Set(closures[group][key].files.filter((f) => f !== target)),
      },
    },
  });
  const badDomain = dropFile('domains', 'sounds', DOMAIN_ENGINE_ENTRIES.sounds[0]);
  const badPack = dropFile('packs', 'survival_ogg', 'showcase/assets/sounds/storm.ashfox');
  assert.throws(
    () => assertDomainClosures(badDomain, fullSnap),
    /Domain "sounds" closure is missing engine entry/,
  );
  assert.throws(
    () => assertDomainClosures(badPack, fullSnap),
    /Pack "survival_ogg" closure is missing bound entry/,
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

'use strict';

const assert = require('node:assert/strict');
const {
  DOMAINS,
  canonical,
  classifyReceiptFile,
  compareReports,
  productDigest,
  showcaseInputs,
} = require('./products');
const {
  DOMAIN_ENGINE_ENTRIES,
  SHOWCASE_DOMAINS,
  assertDomainClosures,
  buildDomainClosures,
  determinismSubsetSnapshot,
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
const { zipSync } = require('fflate');
const path = require('node:path');
const { register } = require('../tests/tsRegister');

const report = (inputs) => ({ format: 'ashfox-product-oracle', version: 1, inputs });
const built = (input, sha) => ({ input, ok: true, files: [{ path: 'assets/a.png', sha256: sha }] });

assert.deepEqual(canonical({ b: 1, a: [new Uint8Array([1])] }), {
  a: [{ bytes: '4bf5122f344554c53bde2ebb8cd2b7e3d1600ad631c385a5d7cce23c7785459a' }],
  b: 1,
});
assert.equal(JSON.stringify(canonical({ b: 1, a: 2 })), '{"a":2,"b":1}');

assert.deepEqual(compareReports(report([built('x', '1')]), report([built('x', '1')])), []);
assert.deepEqual(compareReports(report([built('x', '1')]), report([built('x', '2')])), [
  'x: output changed (assets/a.png)',
]);
assert.deepEqual(compareReports(report([built('x', '1')]), report([])), [
  'x: missing from current build',
]);
assert.deepEqual(compareReports(report([]), report([built('y', '1')])), [
  'y: new input not in baseline',
]);
assert.deepEqual(
  compareReports(
    report([{ input: 'z', ok: false, code: 'a' }]),
    report([{ input: 'z', ok: false, code: 'b' }]),
  ),
  ['z: output changed'],
);

const inputs = showcaseInputs();
assert.deepEqual(inputs, ['showcase/.ashfoxworkspace']);
assert.deepEqual(DOMAINS, [
  'models',
  'sprites',
  'vfx',
  'sounds',
  'structures',
  'worlds',
  'packs',
  'std',
]);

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
  const { readSnapshot } = require('@ashfox/asset-build');
  const root = path.resolve(__dirname, '../..');
  const fullSnap = readSnapshot(path.join(root, 'showcase/.ashfoxworkspace'));
  const closures = buildDomainClosures({ root, snapshot: fullSnap });
  assertDomainClosures(closures, fullSnap);

  // AC1: Per-domain input closure and scope selection (hard-cut #1081).
  const worldScope = selectProductScope(
    ['packages/engine-core/src/compiler/world/compile.ts'],
    closures,
  );
  assert.deepEqual(worldScope.domains, [...DOMAINS]);
  const stormScope = selectProductScope(['showcase/assets/sounds/storm.ashfox'], closures);
  assert.deepEqual(stormScope.domains, ['sounds', 'packs']);
  assert.deepEqual(stormScope.packs, ['survival_ogg', 'voxel_game']);
  const slashScope = selectProductScope(['showcase/assets/sounds/sword_slash.ashfox'], closures);
  assert.deepEqual(slashScope.domains, ['sounds', 'packs']);
  assert.deepEqual(slashScope.packs, ['voxel_game']);
  const unboundScope = selectProductScope(['showcase/assets/sounds/arcane_cast.ashfox'], closures);
  assert.deepEqual(unboundScope.domains, ['sounds']);
  assert.deepEqual(unboundScope.packs, []);
  const presetsScope = selectProductScope(['library/std/core/look/presets.ashfox'], closures);
  assert.deepEqual(presetsScope.domains, ['worlds', 'std']);
  const themeScope = selectProductScope(
    ['library/std/core/theme/medieval_kingdom.ashfox'],
    closures,
  );
  assert.deepEqual(themeScope.domains, ['sounds', 'std']);
  for (const sharedFile of [
    'library/sdk/spec/adoption.json',
    'library/sdk/spec/worldManifest.ts',
    'packages/internal-contracts/src/index.js',
  ]) {
    assert.deepEqual(selectProductScope([sharedFile], closures).domains, [...DOMAINS]);
  }
  assert.deepEqual(selectProductScope(null, closures).domains, [...DOMAINS]);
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

  // AC2: Dropping a domain entry point from its closure fails the guard test.
  const droppedEngine = {
    ...closures,
    domains: {
      ...closures.domains,
      sounds: {
        ...closures.domains.sounds,
        fileSet: new Set(
          closures.domains.sounds.files.filter((f) => f !== 'packages/asset-build/src/index.ts'),
        ),
      },
    },
  };
  assert.throws(
    () => assertDomainClosures(droppedEngine, fullSnap),
    /Domain "sounds" closure is missing engine entry/,
  );
  const droppedAsset = {
    ...closures,
    packs: {
      ...closures.packs,
      survival_ogg: {
        ...closures.packs.survival_ogg,
        fileSet: new Set(
          closures.packs.survival_ogg.files.filter(
            (f) => f !== 'showcase/assets/sounds/storm.ashfox',
          ),
        ),
      },
    },
  };
  assert.throws(
    () => assertDomainClosures(droppedAsset, fullSnap),
    /Pack "survival_ogg" closure is missing bound entry/,
  );

  // Per-domain snapshot narrowing, summary formatting, and per-domain cache hashes.
  const soundsOnly = narrowSnapshotToDomains(fullSnap, ['sounds'], []);
  assert.equal(soundsOnly.narrowed, true);
  assert.deepEqual(
    soundsOnly.snapshot.config.packages.map((p) => p.name),
    ['sounds'],
  );
  assert.deepEqual(soundsOnly.snapshot.config.packs, []);
  const oggPack = narrowSnapshotToDomains(fullSnap, ['sounds', 'packs'], ['survival_ogg']);
  assert.deepEqual(
    oggPack.snapshot.config.packs.map((p) => p.name),
    ['survival_ogg'],
  );
  assert.equal(narrowSnapshotToDomains(fullSnap, ['std'], []).snapshot, null);
  assert.match(formatDomainSummary(unboundScope, DOMAINS).line, /unchanged \(closure\)/);
  const hashesA = hashDomainClosures(closures, SHOWCASE_DOMAINS, 'tc:1', root);
  const hashesB = hashDomainClosures(closures, SHOWCASE_DOMAINS, 'tc:2', root);
  assert.equal(Object.keys(hashesA).length, SHOWCASE_DOMAINS.length);
  assert.notEqual(hashesA.sounds, hashesB.sounds);
  assert.equal(new Set(Object.values(hashesA)).size, SHOWCASE_DOMAINS.length);

  // Per-domain subset checks skip unaffected domains on scoped PR runs.
  const activeScope = selectProductScope(parseChangedFilesEnv(process.env), closures);
  const activeSet = new Set(activeScope.domains);
  const { subset, snapshot: slicedSnap } = determinismSubsetSnapshot(fullSnap);
  assert.equal(subset, true);
  for (const file of [
    'library/std/model/rig/biped.ashfox',
    'library/std/core/look/presets.ashfox',
  ]) {
    const original = fullSnap.files.find((f) => f.path === file);
    assert.ok(original, file);
    assert.equal(
      slicedSnap.files.find((f) => f.path === file),
      original,
    );
  }
  assert.throws(
    () =>
      determinismSubsetSnapshot({
        ...fullSnap,
        files: fullSnap.files.filter((f) => f.path !== 'library/std/model/rig/biped.ashfox'),
      }),
    {
      code: 'source.import',
      message: 'Unresolved import "std/model/rig/biped" from "assets/models/goblin_raider.ashfox"',
    },
  );
  if (activeSet.has('worlds')) {
    assert.deepEqual(
      slicedSnap.config.packages
        .find((p) => p.name === 'worlds')
        .manifest.entries.map((e) => e.name)
        .sort(),
      ['metro_crossing', 'thornhold_basin'],
    );
  }
  if (activeSet.has('sounds')) {
    assert.deepEqual(
      slicedSnap.config.packages
        .find((p) => p.name === 'sounds')
        .manifest.entries.map((e) => e.name),
      ['storm'],
    );
  }
  if (activeSet.has('sprites')) {
    assert.deepEqual(
      slicedSnap.config.packages
        .find((p) => p.name === 'sprites')
        .manifest.entries.map((e) => e.name),
      ['iron_sword'],
    );
  }
  if (activeSet.has('vfx')) {
    assert.deepEqual(
      slicedSnap.config.packages.find((p) => p.name === 'vfx').manifest.entries.map((e) => e.name),
      ['flame_cleave'],
    );
  }
  if (activeSet.has('packs')) {
    assert.deepEqual(
      slicedSnap.config.packs.map((p) => p.name),
      ['survival_ogg'],
    );
  }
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
  require('./oracleCacheSeed.test');
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

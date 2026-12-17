'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  classifyCacheDomain,
  classifySeed,
  finishSeed,
  hashDomainClosures,
  hydrateDomainCaches,
  listCacheEntries,
  readTouchedEntries,
  stageDomainCaches,
  startTouchLog,
} = require('./oracleCacheSeed');

const { SHOWCASE_DOMAINS } = require('./productSubset');
const { dependencyGraph, reachableFiles } = require('./moduleGraph');

const diskCache = require('../../packages/asset-build/src/node/diskCache');
const { cacheJson, validateOggEntry } = require('../../packages/asset-build/src/node/cacheSchema');

const MIB = 1024 * 1024;
const quiet = { log: () => {}, error: () => {} };
const captured = () => {
  const lines = { log: [], error: [] };
  return { lines, log: (line) => lines.log.push(line), error: (line) => lines.error.push(line) };
};
const setMtime = (file, msAgo) => {
  const when = new Date(Date.now() - msAgo);
  fs.utimesSync(file, when, when);
};
const withEnv = (name, value, work) => {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return work();
  } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
};

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-seed-test-')));
try {
  const cache = diskCache.createDiskCache(scratch, 'seed-test');
  const dir = cache.directory;
  const env = diskCache.DISK_CACHE_TOUCH_LOG_ENV;
  const initial = {
    sourceHash: `sha256:${'a'.repeat(64)}`,
    buildKey: `sha256:${'b'.repeat(64)}`,
  };
  const rewritten = { ...initial, buildKey: `sha256:${'c'.repeat(64)}` };

  // Restored archive: a warm hit, an entry rewritten this run, and two stale entries.
  diskCache.writeCacheJson(cache, 'hit', initial);
  diskCache.writeCacheJson(cache, 'rewrite', initial);
  diskCache.writeCacheJson(cache, 'stale-old', initial);
  diskCache.writeCacheBinary(cache, 'stale-new', { ok: true, byteCount: 64 }, [new Uint8Array(64)]);
  // Warm mtime throttling: the hit was used seconds ago, so reading it leaves its mtime alone,
  // while one stale entry is newer than every touched entry. Mtimes cannot pick the seed.
  setMtime(path.join(dir, 'hit.json'), 10_000);
  setMtime(path.join(dir, 'stale-old.json'), 3_600_000);
  const restored = listCacheEntries(dir);
  assert.deepEqual([...restored.keys()].sort(), [
    'hit.json',
    'rewrite.json',
    'stale-new.bin',
    'stale-old.json',
  ]);

  const logDir = startTouchLog(env);
  assert.deepEqual(diskCache.readCacheJson(cache, 'hit', cacheJson.buildIdentity), initial);
  assert.equal(diskCache.readCacheJson(cache, 'absent', cacheJson.buildIdentity), null);
  diskCache.writeCacheJson(cache, 'rewrite', rewritten);
  diskCache.writeCacheBinary(cache, 'fresh', { ok: true, byteCount: 32 }, [new Uint8Array(32)]);
  delete process.env[env];
  assert.ok(fs.statSync(path.join(dir, 'hit.json')).mtimeMs < Date.now() - 5_000);

  // A concurrent worker thread logs to its own file; entries of other caches are ignored.
  fs.writeFileSync(
    path.join(logDir, 'touch-1-7.log'),
    `${path.join(dir, 'hit.json')}\n${path.join(scratch, 'other', 'x.json')}\n`,
  );
  assert.deepEqual([...readTouchedEntries(logDir, dir)].sort(), [
    'fresh.bin',
    'hit.json',
    'rewrite.json',
  ]);

  // Main push trims to exactly the touched entries, whatever their mtimes.
  const out = captured();
  assert.equal(
    finishSeed({ cacheDir: dir, logDir, restored, budgetBytes: 768 * MIB, trim: true, log: out }),
    true,
  );
  assert.deepEqual(fs.readdirSync(dir).sort(), ['fresh.bin', 'hit.json', 'rewrite.json']);
  assert.match(out.lines.log[1], /cache seed 3 entries .*restore 4 entries/u);
  assert.match(out.lines.log[1], /2 hits, 1 written, 0 evicted; 2 stale .*exact warm no$/u);
  assert.equal(fs.existsSync(logDir), false);

  // Exact-seed validation: restoring the seed and rebuilding the same inputs touches every entry,
  // writes nothing and, with the seed inside the budget, prune evicts nothing.
  const seed = listCacheEntries(dir);
  const seedBytes = [...seed.values()].reduce((sum, size) => sum + size, 0);
  const warmLog = startTouchLog(env);
  assert.deepEqual(diskCache.readCacheJson(cache, 'hit', cacheJson.buildIdentity), initial);
  assert.deepEqual(diskCache.readCacheJson(cache, 'rewrite', cacheJson.buildIdentity), rewritten);
  assert.deepEqual(diskCache.readCacheBinary(cache, 'fresh', validateOggEntry)?.meta, {
    ok: true,
    byteCount: 32,
  });
  delete process.env[env];
  withEnv('ASHFOX_CACHE_BUDGET_MB', String(seedBytes / MIB), () => diskCache.pruneDiskCache(cache));
  const warm = classifySeed({
    restored: seed,
    after: listCacheEntries(dir),
    touched: readTouchedEntries(warmLog, dir),
    budgetBytes: seedBytes,
  });
  assert.deepEqual(
    [warm.hits, warm.written, warm.evicted, warm.stale.length, warm.exactWarm, warm.problems],
    [3, 0, 0, 0, true, []],
  );
  // One byte under the seed is a budget eviction, never an exact seed; PR runs skip the trim.
  const tight = captured();
  assert.equal(
    finishSeed({
      cacheDir: dir,
      logDir: warmLog,
      restored: seed,
      budgetBytes: seedBytes - 1,
      trim: true,
      log: tight,
    }),
    false,
  );
  assert.match(tight.lines.error[0], /seed \d+ B exceeds the \d+ B budget/u);
  assert.equal(fs.readdirSync(dir).length, 3);
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}

assert.deepEqual(
  classifySeed({
    restored: new Map(),
    after: new Map(),
    touched: new Set(['missing.bin']),
    budgetBytes: 8,
  }).problems,
  ['1 touched entries were evicted (missing.bin)'],
);
assert.equal(
  finishSeed({
    cacheDir: path.join(os.tmpdir(), 'ashfox-seed-missing'),
    logDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-seed-log-')),
    restored: new Map(),
    budgetBytes: 1,
    trim: false,
    log: quiet,
  }),
  true,
);

// Per-domain cache classification, staging, and hydration roundtrip (#1081).
const domainScratch = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-domain-seed-')),
);
try {
  const domainCache = diskCache.createDiskCache(domainScratch, 'domain-test');
  const srcDir = domainCache.directory;
  const stagedRoot = path.join(domainScratch, 'domains');
  const restoredDir = path.join(domainScratch, 'restored');
  const blob = [new Uint8Array(8)];
  diskCache.writeCacheBinary(domainCache, 'k-world', { productKind: 'world' }, blob);
  diskCache.writeCacheBinary(domainCache, 'k-sound', { sounds: [{ id: 'storm' }] }, blob);
  diskCache.writeCacheBinary(domainCache, 'k-pack', { ok: true, byteCount: 8 }, blob);
  diskCache.writeCacheBinary(domainCache, 'k-model', { productKind: 'model' }, blob);
  diskCache.writeCacheBinary(domainCache, 'k-vfx', { productKind: 'vfx' }, blob);
  diskCache.writeCacheJson(domainCache, 'k-meta', { ok: true });
  const byDomain = {};
  for (const file of fs.readdirSync(srcDir).sort()) {
    const d = classifyCacheDomain(srcDir, file);
    byDomain[d] = (byDomain[d] ?? 0) + 1;
  }
  assert.deepEqual(byDomain, { worlds: 1, sounds: 1, packs: 1, models: 1, vfx: 1, shared: 1 });
  const domains = ['models', 'sprites', 'vfx', 'sounds', 'structures', 'worlds', 'packs'];
  const counts = stageDomainCaches(srcDir, stagedRoot, domains);
  assert.deepEqual(counts, {
    models: 2,
    sprites: 1,
    vfx: 2,
    sounds: 2,
    structures: 1,
    worlds: 2,
    packs: 2,
  });
  const hydrated = hydrateDomainCaches(stagedRoot, restoredDir, domains);
  assert.deepEqual(hydrated, listCacheEntries(srcDir));
  assert.deepEqual(fs.readdirSync(restoredDir).sort(), fs.readdirSync(srcDir).sort());
} finally {
  fs.rmSync(domainScratch, { recursive: true, force: true });
}

const bounds = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-seed-bounds-')));
try {
  const cache = diskCache.createDiskCache(bounds, 'bounds', {
    cacheDir: path.join(bounds, 'packs'),
  });
  const dir = cache.directory;
  const meta = { ok: true, byteCount: 8 };
  const target = path.join(dir, 'entry.bin');
  const restore = (bytes) =>
    withEnv('ASHFOX_CACHE_BUDGET_MB', String(bytes / MIB), () =>
      hydrateDomainCaches(bounds, path.join(bounds, 'restored'), ['packs']),
    );
  assert.equal(classifyCacheDomain(dir, 'entry.bin'), null);
  assert.equal(restore(100).size, 0);
  diskCache.writeCacheBinary(cache, 'entry', meta, [new Uint8Array(8)]);
  const raw = fs.readFileSync(target);
  const invalid = [
    raw.subarray(0, 7),
    raw.subarray(0, -1),
    Buffer.from(raw).fill('2', 7, 8), // unsupported envelope version
    Buffer.from(raw).fill(0xff, 8, 12),
    Buffer.from(raw).fill(0, raw.indexOf('{'), raw.indexOf('{') + 1),
    Buffer.concat([raw, Buffer.alloc(1)]),
  ];
  for (const bytes of invalid) {
    fs.writeFileSync(target, bytes);
    assert.equal(diskCache.readCacheBinary(cache, 'entry', validateOggEntry), null);
    assert.equal(classifyCacheDomain(dir, 'entry.bin'), null);
    assert.equal(restore(100).size, 0);
  }
  fs.writeFileSync(target, raw);
  withEnv('ASHFOX_CACHE_BUDGET_MB', String((raw.length - 1) / MIB), () => {
    assert.equal(classifyCacheDomain(dir, 'entry.bin'), null);
    assert.equal(diskCache.readCacheBinary(cache, 'entry', validateOggEntry), null);
  });
  assert.equal(restore(raw.length - 1).size, 0);
  diskCache.writeCacheBinary(cache, 'second', meta, [new Uint8Array(8)]);
  assert.deepEqual(restore(raw.length), new Map([['entry.bin', raw.length]]));
  const restored = { ...cache, directory: path.join(bounds, 'restored') };
  assert.deepEqual(diskCache.readCacheBinary(restored, 'entry', validateOggEntry)?.meta, meta);
  assert.equal(diskCache.readCacheBinary(restored, 'second', validateOggEntry), null);
} finally {
  fs.rmSync(bounds, { recursive: true, force: true });
}

console.log('oracle cache seed: touched-entry trim, exact warm seed and bounded restore ok');

const checkCacheIdentity = (closures, unprovable, repoRoot) => {
  const entry = path.join(repoRoot, 'entry.ts'),
    dep = path.join(repoRoot, 'dep.ts');
  const graph = dependencyGraph(
    [entry, dep],
    new Map([
      [entry, "import './dep'"],
      [dep, "export * from './missing'"],
    ]),
  );
  assert.equal(reachableFiles(graph, [entry]), null);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oracle-key-'));
  try {
    const hash = (c) => hashDomainClosures(c, SHOWCASE_DOMAINS, 'tc', root);
    for (const file of [
      'package-lock.json',
      'packages/asset-build/package.json',
      'packages/asset-build/README.md',
      'packages/library/sdk/spec/ambience.vectors.json',
      'scripts/tests/tsRegister.js',
    ]) {
      const target = path.join(root, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, 'before');
      const before = hash(closures);
      fs.writeFileSync(target, 'after');
      const after = hash(closures);
      for (const domain of SHOWCASE_DOMAINS) assert.notEqual(before[domain], after[domain], file);
    }
    const packedSound = closures.domains.sounds.files.find(
      (file) =>
        file.startsWith('docs/showcase/assets/sounds/') && closures.domains.packs.fileSet.has(file),
    );
    assert.ok(packedSound);
    const sound = path.join(root, packedSound);
    fs.mkdirSync(path.dirname(sound), { recursive: true });
    fs.writeFileSync(sound, 'before');
    const beforeSound = hash(closures);
    fs.writeFileSync(sound, 'after');
    const afterSound = hash(closures);
    assert.deepEqual(
      SHOWCASE_DOMAINS.filter((domain) => beforeSound[domain] !== afterSound[domain]),
      ['sounds', 'packs'],
    );
    const before = hash(unprovable);
    fs.writeFileSync(path.join(root, 'README.md'), 'changed');
    const after = hash(unprovable);
    for (const domain of SHOWCASE_DOMAINS) assert.notEqual(before[domain], after[domain]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

module.exports = { checkCacheIdentity };

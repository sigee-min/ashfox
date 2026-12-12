'use strict';

/**
 * Product oracle cache seed (#516): main saves exactly the showcase disk cache entries one oracle
 * invocation read or wrote. Every thread logs the entries it touched, so the seed never depends
 * on mtimes, which LRU throttling leaves unrefreshed for warm hits and fresh for stale files.
 */
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');
const { sha256 } = require('../shared');
const { isProductInput } = require('./classifyCiChanges.mjs');

const CACHE_ENTRY_RE = /\.(json|bin)$/u;
const BINARY_MAGIC = Buffer.from('ASHFCAC1', 'ascii');
const PRODUCT_KIND_DOMAIN = Object.freeze({
  model: 'models',
  sprite: 'sprites',
  vfx: 'vfx',
  sound: 'sounds',
  structure: 'structures',
  world: 'worlds',
});

const linkOrCopy = (src, dest) => {
  if (fs.existsSync(dest)) return false;
  try {
    fs.linkSync(src, dest);
  } catch {
    fs.copyFileSync(src, dest);
  }
  return true;
};

const readBinaryCacheMeta = (filePath) => {
  const fd = fs.openSync(filePath, 'r');
  try {
    const head = Buffer.alloc(16);
    if (fs.readSync(fd, head, 0, 16, 0) < 16 || !head.subarray(0, 8).equals(BINARY_MAGIC)) {
      return null;
    }
    const metaLen = head.readUInt32LE(8);
    const blobCount = head.readUInt32LE(12);
    const metaOffset = 16 + blobCount * 4;
    const metaBuf = Buffer.alloc(metaLen);
    if (fs.readSync(fd, metaBuf, 0, metaLen, metaOffset) < metaLen) return null;
    return JSON.parse(metaBuf.toString('utf8'));
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
};

/** Classifies a cache entry file to its owning showcase domain, or `'shared'` for metadata. */
const classifyCacheDomain = (cacheDir, fileName) => {
  if (!fileName.endsWith('.bin')) return 'shared';
  const meta = readBinaryCacheMeta(path.join(cacheDir, fileName));
  if (!meta || typeof meta !== 'object') return 'shared';
  if (typeof meta.productKind === 'string' && PRODUCT_KIND_DOMAIN[meta.productKind]) {
    return PRODUCT_KIND_DOMAIN[meta.productKind];
  }
  if (Array.isArray(meta.sounds)) return 'sounds';
  return 'packs';
};

/** Stages trimmed cache entries into per-domain directories for independent cache archives. */
const stageDomainCaches = (cacheDir, domainCacheRoot, domains) => {
  const counts = Object.fromEntries(domains.map((domain) => [domain, 0]));
  for (const domain of domains) {
    const dir = path.join(domainCacheRoot, domain);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
  }
  const entries = [...listCacheEntries(cacheDir).keys()].sort();
  for (const fileName of entries) {
    const src = path.join(cacheDir, fileName);
    const owner = classifyCacheDomain(cacheDir, fileName);
    const targets = owner === 'shared' ? domains : domains.includes(owner) ? [owner] : [];
    for (const domain of targets) {
      if (linkOrCopy(src, path.join(domainCacheRoot, domain, fileName))) counts[domain] += 1;
    }
  }
  for (const domain of domains) {
    if (counts[domain] === 0) {
      fs.writeFileSync(path.join(domainCacheRoot, domain, '.domain-seed'), `${domain}\n`);
    }
  }
  return counts;
};

/** Hydrates `cacheDir` from restored per-domain cache directories before compilation. */
const hydrateDomainCaches = (domainCacheRoot, cacheDir, domains) => {
  if (!fs.existsSync(domainCacheRoot)) return 0;
  fs.mkdirSync(cacheDir, { recursive: true });
  let hydrated = 0;
  for (const domain of domains) {
    const dir = path.join(domainCacheRoot, domain);
    if (!fs.existsSync(dir)) continue;
    for (const fileName of [...listCacheEntries(dir).keys()].sort()) {
      if (linkOrCopy(path.join(dir, fileName), path.join(cacheDir, fileName))) hydrated += 1;
    }
  }
  return hydrated;
};

/** Creates an empty touch log directory and points every later cache access at it. */
const startTouchLog = (envName, env = process.env) => {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-cache-touch-'));
  env[envName] = logDir;
  return logDir;
};

/** Maps each cache entry file name to its byte size; a missing directory has no entries. */
const listCacheEntries = (cacheDir) => {
  const entries = new Map();
  let names;
  try {
    names = fs.readdirSync(cacheDir, { withFileTypes: true });
  } catch {
    return entries;
  }
  for (const entry of names) {
    if (!entry.isFile() || !CACHE_ENTRY_RE.test(entry.name)) continue;
    entries.set(entry.name, fs.statSync(path.join(cacheDir, entry.name)).size);
  }
  return entries;
};

/** Entry file names in `cacheDir` that any thread logged as read or written. */
const readTouchedEntries = (logDir, cacheDir) => {
  const root = path.resolve(cacheDir);
  const touched = new Set();
  for (const name of fs.readdirSync(logDir).sort()) {
    const lines = fs.readFileSync(path.join(logDir, name), 'utf8').split('\n');
    for (const line of lines) {
      if (line !== '' && path.dirname(line) === root) touched.add(path.basename(line));
    }
  }
  return touched;
};

const sumBytes = (entries, names) => {
  let bytes = 0;
  for (const name of names) bytes += entries.get(name) ?? 0;
  return bytes;
};

/**
 * Classifies the cache after the cached oracle pass. The seed is the touched entries; it is exact
 * when every touched entry survived pruning and the seed fits the budget, so restoring it and
 * rebuilding the same inputs evicts nothing. A restore larger than the budget is a legacy archive
 * saved before the single budget: its untouched entries may be evicted, which is not a seed fault.
 */
const classifySeed = ({ restored, after, touched, budgetBytes }) => {
  const seed = [...touched].filter((name) => after.has(name)).sort();
  const missing = [...touched].filter((name) => !after.has(name)).sort();
  const stale = [...after.keys()].filter((name) => !touched.has(name)).sort();
  const hits = [...touched].filter((name) => restored.has(name)).length;
  const evicted = [...restored.keys()].filter((name) => !after.has(name)).length;
  const restoredBytes = sumBytes(restored, restored.keys());
  const seedBytes = sumBytes(after, seed);
  const problems = [];
  if (missing.length > 0) {
    problems.push(`${missing.length} touched entries were evicted (${missing.slice(0, 3)})`);
  }
  if (seedBytes > budgetBytes) {
    problems.push(`seed ${seedBytes} B exceeds the ${budgetBytes} B budget`);
  }
  return {
    restoredCount: restored.size,
    restoredBytes,
    restore: restoredBytes > budgetBytes ? 'legacy-oversized' : 'within-budget',
    hits,
    written: touched.size - hits,
    evicted,
    seed,
    seedBytes,
    stale,
    staleBytes: sumBytes(after, stale),
    exactWarm: problems.length === 0 && hits === restored.size && hits === touched.size,
    problems,
  };
};

const formatSeedReport = (report, budgetBytes) =>
  `ashfox product oracle: cache seed ${report.seed.length} entries ${report.seedBytes} B ` +
  `(budget ${budgetBytes} B); restore ${report.restore} ${report.restoredCount} entries ` +
  `${report.restoredBytes} B: ${report.hits} hits, ${report.written} written, ` +
  `${report.evicted} evicted; ${report.stale.length} stale ${report.staleBytes} B; ` +
  `exact warm ${report.exactWarm ? 'yes' : 'no'}`;

/** Deletes every cache file outside the seed, so the saved archive holds only touched entries. */
const trimToSeed = (cacheDir, seed) => {
  if (!fs.existsSync(cacheDir)) return 0;
  const keep = new Set(seed);
  let removed = 0;
  for (const entry of fs.readdirSync(cacheDir, { withFileTypes: true })) {
    if (keep.has(entry.name)) continue;
    fs.rmSync(path.join(cacheDir, entry.name), { recursive: true, force: true });
    removed += 1;
  }
  return removed;
};

/**
 * Validates the seed after the cached pass and, when `trim` is set (main push only), removes
 * everything else from the cache directory. Returns false when the seed is incomplete or over
 * budget, which would make the next restore rebuild or evict.
 */
const finishSeed = ({ cacheDir, logDir, restored, budgetBytes, trim, log = console }) => {
  const report = classifySeed({
    restored,
    after: listCacheEntries(cacheDir),
    touched: readTouchedEntries(logDir, cacheDir),
    budgetBytes,
  });
  log.log(formatSeedReport(report, budgetBytes));
  fs.rmSync(logDir, { recursive: true, force: true });
  if (report.problems.length > 0) {
    for (const problem of report.problems) log.error(`ashfox cache seed invalid: ${problem}`);
    return false;
  }
  if (trim) {
    const removed = trimToSeed(cacheDir, report.seed);
    log.log(`ashfox product oracle: cache seed trimmed ${removed} untouched files before save`);
  }
  return true;
};

/** Showcase disk cache file names; pass 1 logs what it reused against what it rebuilt. */
const diskCacheFiles = (cacheDir) => {
  try {
    return new Set(fs.readdirSync(cacheDir));
  } catch {
    return new Set();
  }
};

/** Counts pass-1 cache writes by key prefix (`b-wld-…` → `b-wld`): each one is a cache miss. */
const logDiskCacheReuse = (before, after, log = console) => {
  const counts = {};
  for (const name of after) {
    if (before.has(name)) continue;
    const prefix = name.split('-').slice(0, 2).join('-');
    counts[prefix] = (counts[prefix] ?? 0) + 1;
  }
  const written = Object.values(counts).reduce((sum, count) => sum + count, 0);
  const evicted = [...before].filter((name) => !after.has(name)).length;
  const detail = JSON.stringify(Object.fromEntries(Object.entries(counts).sort()));
  log.log(
    `ashfox product oracle: disk cache ${before.size} files restored, ${written} written ` +
      `${detail}, ${evicted} evicted`,
  );
};

/** Validates the touched-entry seed; main push (`ASHFOX_ORACLE_SEED_CACHE=1`) trims and stages domains. */
const finishOracleSeed = ({
  build,
  cacheDir,
  domainCacheDir,
  domains,
  logDir,
  restored,
  scope,
}) => {
  delete process.env[build.DISK_CACHE_TOUCH_LOG_ENV];
  const trim = process.env.ASHFOX_ORACLE_SEED_CACHE === '1' && scope.full;
  const ok = finishSeed({
    cacheDir,
    logDir,
    restored,
    budgetBytes: build.diskCacheBudgetBytes(),
    trim,
  });
  if (ok && trim) {
    const staged = stageDomainCaches(cacheDir, domainCacheDir, domains);
    console.log(`ashfox product oracle: staged domain caches ${JSON.stringify(staged)}`);
  }
  return ok;
};

const GLOBAL_PRODUCT_EXACT = new Set([
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  ...['products.js', 'products.test.js', 'productSubset.js', 'gltfGate.js', 'moduleGraph.js'].map(
    (f) => `scripts/quality/${f}`,
  ),
  'scripts/quality/domainEntries.test.js',
  'scripts/quality/oracleCacheSeed.js',
  'scripts/quality/oracleCacheSeed.test.js',
  'scripts/quality/classifyCiChanges.mjs',
  'scripts/quality/runParallelChecks.js',
  'scripts/quality/taskTelemetry.js',
  'scripts/tests/unitTimings.js',
  'scripts/tests/discovery.js',
  'scripts/tests/tsRegister.js',
]);
const GLOBAL_PRODUCT_PREFIXES = Object.freeze(
  '.github/ scripts/shared/ packages/internal-contracts/ packages/library/sdk/ apps/cli/'.split(
    ' ',
  ),
);
const isGlobalProductInput = (file) =>
  GLOBAL_PRODUCT_EXACT.has(file) ||
  /^tsconfig\.[^/]+\.json$/u.test(file) ||
  /^(?:packages|apps)\/[^/]+\/package\.json$/u.test(file) ||
  GLOBAL_PRODUCT_PREFIXES.some((prefix) => file.startsWith(prefix));

const repositoryFiles = (root) =>
  execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
    .split('\0')
    .filter(Boolean);

// Unknown product inputs are shared, not an empty/no-op scope. For an incomplete
// graph even a path classified as non-product is no longer proven irrelevant.
const additionalProductInputs = (repoFiles, domains, unprovable) => {
  if (unprovable) return repoFiles;
  const known = new Set(Object.values(domains).flatMap((record) => record.files));
  return repoFiles.filter((file) => !known.has(file) && isProductInput(file));
};

/** Computes per-domain cache hashes from each showcase domain's closure files plus `toolchain`. */
const hashDomainClosures = (closures, domains, toolchain, root) => {
  const fileDigest = new Map();
  const digestOf = (relPath) => {
    let value = fileDigest.get(relPath);
    if (value === undefined) {
      const full = path.join(root, relPath);
      value = fs.existsSync(full) ? sha256(fs.readFileSync(full)) : 'missing';
      fileDigest.set(relPath, value);
    }
    return value;
  };
  const hashes = {};
  for (const domain of domains) {
    const payload = [
      `toolchain:${toolchain}`,
      `domain:${domain}`,
      ...closures.domains[domain].files.map((file) => `${file}:${digestOf(file)}`),
    ].join('\n');
    hashes[domain] = sha256(payload);
  }
  return hashes;
};

const parseChangedFilesEnv = (env = process.env) => {
  if (env.ASHFOX_CI_EVENT !== 'pull_request') return null;
  const raw = env.ASHFOX_CI_CHANGED_FILES;
  if (!raw || raw === 'null') return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

const formatDomainSummary = (scope, domains) => {
  const selected = new Set(scope.domains);
  const rows = domains.map(
    (domain) => `| ${domain} | ${selected.has(domain) ? 'affected' : 'unchanged (closure)'} |`,
  );
  const skipped = domains.filter((domain) => !selected.has(domain));
  const line =
    `ashfox product oracle scope (${scope.reason}): ${scope.domains.length}/${domains.length} domains; affected: ${scope.domains.join(', ') || 'none'}` +
    (skipped.length ? `; skipped: ${skipped.join(', ')} [unchanged (closure)]` : ' (all)');
  const markdown = `### Product oracle domain scope (${scope.reason})\n\n| Domain | Status |\n| --- | --- |\n${rows.join('\n')}\n`;
  return { line, markdown };
};

module.exports = Object.freeze({
  additionalProductInputs,
  classifyCacheDomain,
  classifySeed,
  diskCacheFiles,
  finishOracleSeed,
  finishSeed,
  formatDomainSummary,
  hashDomainClosures,
  isGlobalProductInput,
  hydrateDomainCaches,
  listCacheEntries,
  logDiskCacheReuse,
  parseChangedFilesEnv,
  readTouchedEntries,
  repositoryFiles,
  stageDomainCaches,
  startTouchLog,
});

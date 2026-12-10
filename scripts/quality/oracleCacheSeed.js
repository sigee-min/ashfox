'use strict';

/**
 * Product oracle cache seed (#516): main saves exactly the showcase disk cache entries one oracle
 * invocation read or wrote. Every thread logs the entries it touched, so the seed never depends
 * on mtimes, which LRU throttling leaves unrefreshed for warm hits and fresh for stale files.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CACHE_ENTRY_RE = /\.(json|bin)$/u;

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

module.exports = Object.freeze({
  classifySeed,
  finishSeed,
  listCacheEntries,
  readTouchedEntries,
  startTouchLog,
});

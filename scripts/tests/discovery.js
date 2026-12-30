'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { compareText } = require('../shared');

const canonicalPath = (value) => value.replace(/\\/g, '/');
const compareCodeUnits = (left, right) => compareText(canonicalPath(left), canonicalPath(right));

const discoverTests = (directory, suffix = '.test.ts') => {
  const files = [];
  const visit = (owner) => {
    const entries = fs
      .readdirSync(owner, { withFileTypes: true })
      .sort((left, right) => compareCodeUnits(left.name, right.name));
    for (const entry of entries) {
      const target = path.join(owner, entry.name);
      if (entry.isDirectory()) visit(target);
      else if (entry.isFile() && entry.name.endsWith(suffix)) {
        files.push(target);
      }
    }
  };
  visit(directory);
  return files.sort(compareCodeUnits);
};

const parseShardSpec = (raw) => {
  if (typeof raw !== 'string') {
    throw new Error(`Invalid shard spec: ${String(raw)}`);
  }
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(raw.trim());
  if (!match) {
    throw new Error(
      `Invalid shard spec "${raw}"; expected "<index>/<total>" with positive integers.`,
    );
  }
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (!Number.isSafeInteger(total) || index > total) {
    throw new Error(`Invalid shard index ${index} for total ${total}.`);
  }
  return { index, total };
};

const resolveShard = (shard) => {
  if (!shard) return null;
  return typeof shard === 'string'
    ? parseShardSpec(shard)
    : parseShardSpec(`${shard.index}/${shard.total}`);
};

// Share the runners' isolation criteria with CI inventory.
const POOL_SUBJECT_TESTS = new Set([
  'build.test.ts',
  'perfcaching.test.ts',
  'worldbundle.test.ts',
  'showcasecache.test.ts',
  'studiorig.test.ts',
  'worldshot.test.ts',
]);

const isPoolSubject = (file) => POOL_SUBJECT_TESTS.has(path.basename(file));

const isHeavyEngine = (file, repoRoot) => {
  const heavy = require('../config/ci-tiers.json').heavy;
  const key = repoRoot ? canonicalPath(path.relative(repoRoot, file)) : canonicalPath(file);
  return heavy.includes(key);
};

// Stable repository order within each stratum. When `weight` is provided, assign each
// stratum heaviest-first, carrying the load through all sequential phases.
const shardQueue = (
  files,
  { index, total },
  id = (file) => file,
  stratum = () => 0,
  weight,
  setup,
) => {
  const unique = new Map(files.map((file) => [canonicalPath(id(file)), file]));
  const keys = [...unique.keys()].sort(compareText);
  if (!weight) {
    const counts = new Map();
    const queue = [];
    for (const key of keys) {
      const file = unique.get(key);
      const group = stratum(file);
      const count = counts.get(group) ?? 0;
      counts.set(group, count + 1);
      if (count % total === index - 1) queue.push(file);
    }
    return queue;
  }
  const byGroup = new Map();
  for (const key of keys) {
    const file = unique.get(key);
    const group = stratum(file);
    if (!byGroup.has(group)) byGroup.set(group, []);
    byGroup.get(group).push([key, file, weight(file)]);
  }
  const loads = new Array(total).fill(0);
  let setupTarget;
  const queue = [];
  for (const group of [...byGroup.keys()].sort((a, b) => a - b)) {
    const items = byGroup.get(group).sort((a, b) => b[2] - a[2] || compareText(a[0], b[0]));
    let setupCost = 0;
    for (const [key, file, cost] of items) {
      const fixed = setup?.(file);
      const target =
        fixed && setupTarget !== undefined ? setupTarget : loads.indexOf(Math.min(...loads));
      if (fixed && setupTarget === undefined) {
        setupTarget = target;
        setupCost = fixed;
      }
      loads[target] += cost;
      if (target === index - 1) queue.push([key, file]);
    }
    // Preserve the heavy stratum placement, then seed independent work with setup once.
    if (setupCost) loads[setupTarget] += setupCost;
  }
  return queue.sort((a, b) => compareText(a[0], b[0])).map(([, file]) => file);
};

/**
 * `ASHFOX_TEST_FILES` names a JSON list of repository-relative test files: for exact selection. Every listed file must be among the discovered tests.
 */
const selectListedFiles = (filtered, listFile, repoRoot, label) => {
  const wanted = JSON.parse(fs.readFileSync(listFile, 'utf8'));
  if (!Array.isArray(wanted)) throw new Error(`${listFile}: expected a JSON array of files`);
  const byRelative = new Map(
    filtered.map((file) => [canonicalPath(path.relative(repoRoot, file)), file]),
  );
  const unknown = wanted.filter((file) => !byRelative.has(file));
  if (unknown.length) throw new Error(`${label}: unknown listed files [${unknown.join(', ')}]`);
  return wanted.map((file) => byRelative.get(file)).sort(compareCodeUnits);
};

const selectTests = (tests, options = {}) => {
  const filter = options.filter;
  const id = (file) =>
    options.repoRoot ? canonicalPath(path.relative(options.repoRoot, file)) : canonicalPath(file);
  if (options.tier === 'standard')
    tests = tests.filter(
      (file) => !Object.hasOwn(require('../config/ci-tiers.json').nightly, id(file)),
    );
  const filtered = filter ? tests.filter((test) => test.includes(filter)) : tests;
  const shard = resolveShard(options.shard);
  let selected = filtered;
  if (options.listFile) {
    if (shard) throw new Error('ASHFOX_TEST_FILES and --shard are exclusive.');
    selected = selectListedFiles(filtered, options.listFile, options.repoRoot, options.label);
  } else if (shard) {
    selected = shardQueue(filtered, shard, id, options.heavy);
  }
  if (selected.length === 0) {
    const label = options.label || 'test files';
    if (filter) throw new Error(`No ${label} matched filter: ${filter}`);
    if (shard) throw new Error(`No ${label} selected for shard ${shard.index}/${shard.total}.`);
    throw new Error(`No ${label} discovered.`);
  }
  return selected;
};

const requireTests = (tests) => tests.map((test) => require(test));

// Isolated subjects start first and own all CPUs until their worker drains.
function* cliBatches(files, isolated = isPoolSubject) {
  const ordinary = [];
  for (const file of files) {
    if (isolated(file)) yield [file];
    else ordinary.push(file);
  }
  if (ordinary.length) yield ordinary;
}

const integrationRoots = ['apps/cli', 'packages/asset-build', 'packages/render-core'];
module.exports = {
  integrationRoots,
  isPoolSubject,
  isHeavyEngine,
  discoverTests,
  shardQueue,
  parseShardSpec,
  cliBatches,
  requireTests,
  selectTests,
};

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
  if (index > total) {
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

/**
 * LPT over measured weights into `total` buckets. An item matching `exclusive` takes the
 * least-loaded bucket that holds no other exclusive item, so each exclusive item owns its own
 * bucket. Returns every bucket as `{ load, items }`; `ciShardPlan.mjs` packs CI jobs with it.
 */
const packByWeight = (items, total, weight, exclusive = () => false, key = (item) => item) => {
  const buckets = Array.from({ length: total }, () => ({ load: 0, items: [], exclusive: false }));
  const sorted = [...items]
    .map((item) => ({ item, weight: Math.max(1, Number(weight(item)) || 1) }))
    .sort(
      (left, right) =>
        right.weight - left.weight || compareCodeUnits(key(left.item), key(right.item)),
    );
  for (const entry of sorted) {
    const isExclusive = exclusive(entry.item);
    const candidates = isExclusive ? buckets.filter((bucket) => !bucket.exclusive) : buckets;
    if (candidates.length === 0) {
      throw new Error(`More exclusive test files than ${total} shards (${key(entry.item)}).`);
    }
    let target = candidates[0];
    for (const bucket of candidates) {
      if (bucket.load < target.load) target = bucket;
    }
    target.load += entry.weight;
    target.items.push(entry.item);
    if (isExclusive) target.exclusive = true;
  }
  return buckets.map(({ load, items: packed }) => ({ load, items: packed }));
};

const shardByWeight = (filtered, shard, weight, exclusive = () => false) =>
  packByWeight(filtered, shard.total, weight, exclusive)[shard.index - 1].items.sort(
    compareCodeUnits,
  );

/**
 * `ASHFOX_TEST_FILES` names a JSON list of repository-relative test files: the exact unit set
 * a CI `tests (k)` job owns. Every listed file must be among the discovered tests.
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
  const filtered = filter ? tests.filter((test) => test.includes(filter)) : tests;
  const shard = resolveShard(options.shard);
  let selected = filtered;
  if (options.listFile) {
    if (shard) throw new Error('ASHFOX_TEST_FILES and --shard are exclusive.');
    selected = selectListedFiles(filtered, options.listFile, options.repoRoot, options.label);
  } else if (shard) {
    selected =
      typeof options.weight === 'function'
        ? shardByWeight(filtered, shard, options.weight, options.exclusive)
        : filtered.filter((_, idx) => idx % shard.total === shard.index - 1);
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

module.exports = {
  discoverTests,
  packByWeight,
  parseShardSpec,
  requireTests,
  selectTests,
};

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

// Independent halves keep shard membership stable while separating adjacent suites
// that build large worlds concurrently when dispatched in filename order.
const shardQueue = (files, { index, total }, id = (file) => file) => {
  const queue = [];
  for (const file of files) {
    const key = canonicalPath(id(file));
    const hash = require('node:crypto').createHash('sha256').update(key).digest();
    if (hash.readUInt32BE(0) % total === index - 1)
      queue.push({ file, key, rank: hash.readUInt32BE(16) });
  }
  queue.sort((a, b) => a.rank - b.rank || compareText(a.key, b.key));
  return queue.map(({ file }) => file);
};

/**
 * `ASHFOX_TEST_FILES` names a JSON list of repository-relative test files: for local selection. Every listed file must be among the discovered tests.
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
    selected = shardQueue(filtered, shard, id);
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

const integrationRoots = ['apps/cli', 'packages/asset-build', 'packages/render-core'];
module.exports = {
  integrationRoots,
  discoverTests,
  shardQueue,
  parseShardSpec,
  requireTests,
  selectTests,
};

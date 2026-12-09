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
 * LPT over measured weights. A file matching `exclusive` takes the least-loaded shard that
 * holds no other exclusive file, so each exclusive file owns its own slot.
 */
const shardByWeight = (filtered, shard, weight, exclusive = () => false) => {
  const buckets = Array.from({ length: shard.total }, () => ({
    load: 0,
    files: [],
    exclusive: false,
  }));
  const sorted = [...filtered]
    .map((file) => ({ file, weight: Math.max(1, Number(weight(file)) || 1) }))
    .sort((left, right) => right.weight - left.weight || compareCodeUnits(left.file, right.file));
  for (const item of sorted) {
    const isExclusive = exclusive(item.file);
    const candidates = isExclusive ? buckets.filter((bucket) => !bucket.exclusive) : buckets;
    if (candidates.length === 0) {
      throw new Error(`More exclusive test files than ${shard.total} shards (${item.file}).`);
    }
    let target = candidates[0];
    for (const bucket of candidates) {
      if (bucket.load < target.load) target = bucket;
    }
    target.load += item.weight;
    target.files.push(item.file);
    if (isExclusive) target.exclusive = true;
  }
  return buckets[shard.index - 1].files.sort(compareCodeUnits);
};

const selectTests = (tests, options = {}) => {
  const filter = options.filter;
  const filtered = filter ? tests.filter((test) => test.includes(filter)) : tests;
  const shard = resolveShard(options.shard);
  let selected = filtered;
  if (shard) {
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
  parseShardSpec,
  requireTests,
  selectTests,
};

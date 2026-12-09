'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { discoverTests, parseShardSpec, requireTests, selectTests } = require('./discovery');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-tests-'));
try {
  const nested = path.join(root, 'owner', 'nested');
  fs.mkdirSync(nested, { recursive: true });
  const first = path.join(root, 'root.test.js');
  const second = path.join(nested, 'sentinel.test.js');
  fs.writeFileSync(first, 'globalThis.__ashfoxDiscoverySentinel.push("root");');
  fs.writeFileSync(second, 'globalThis.__ashfoxDiscoverySentinel.push("nested");');
  fs.writeFileSync(path.join(nested, 'ignored.ts'), 'ignored');
  const discovered = discoverTests(root, '.test.js');
  assert.deepEqual(
    discovered,
    [second, first],
    'test discovery recursively includes nested owner tests in stable order',
  );
  assert.throws(
    () => selectTests([], { label: 'contract tests' }),
    /No contract tests discovered/,
    'runner contract rejects an accidentally empty suite',
  );
  assert.deepEqual(
    selectTests(['C:\\repo\\tests\\schema\\policy.test.ts'], {
      filter: path.win32.join('schema', 'policy.test.ts'),
      label: 'Windows tests',
    }),
    ['C:\\repo\\tests\\schema\\policy.test.ts'],
    'platform-native practical filters match Windows test paths',
  );
  assert.deepEqual(parseShardSpec('1/4'), { index: 1, total: 4 }, 'parses valid shard specs');
  for (const invalid of ['0/4', '5/4', '1/0', 'abc', '1/']) {
    assert.throws(
      () => parseShardSpec(invalid),
      /Invalid shard/,
      `rejects invalid shard ${invalid}`,
    );
  }
  const shardFixtures = [
    'a.test.ts',
    'b.test.ts',
    'c.test.ts',
    'd.test.ts',
    'e.test.ts',
    'f.test.ts',
  ];
  const combinedShards = [1, 2, 3, 4].flatMap((index) =>
    selectTests(shardFixtures, { shard: { index, total: 4 }, label: 'sharded tests' }),
  );
  assert.deepEqual(
    combinedShards.slice().sort(),
    shardFixtures,
    'union across shards matches full sorted test set with no gaps or duplicates',
  );
  assert.throws(
    () => selectTests(['only.test.ts'], { shard: '2/4', label: 'sharded tests' }),
    /No sharded tests selected for shard 2\/4/,
    'rejects empty shard selection',
  );
  const weightMap = new Map([
    ['heavy1.test.ts', 70],
    ['heavy2.test.ts', 60],
    ['heavy3.test.ts', 50],
    ['heavy4.test.ts', 40],
    ['med1.test.ts', 20],
    ['med2.test.ts', 15],
    ['light1.test.ts', 1],
    ['light2.test.ts', 1],
  ]);
  const weightedFixtures = [...weightMap.keys()].sort();
  const weightedShards = [1, 2, 3, 4].map((index) =>
    selectTests(weightedFixtures, {
      shard: { index, total: 4 },
      weight: (file) => weightMap.get(file) ?? 1,
      label: 'weighted sharded tests',
    }),
  );
  assert.deepEqual(
    weightedShards.flat().sort(),
    weightedFixtures.slice().sort(),
    'weighted LPT shards partition full test set without gaps or duplicates',
  );
  const loads = weightedShards.map((files) =>
    files.reduce((sum, file) => sum + (weightMap.get(file) ?? 1), 0),
  );
  assert.ok(
    Math.max(...loads) - Math.min(...loads) <= 25,
    `weighted LPT shards must balance load cleanly: ${loads.join(', ')}`,
  );
  const exclusiveShards = [1, 2, 3, 4].map((index) =>
    selectTests(weightedFixtures, {
      shard: { index, total: 4 },
      weight: (file) => weightMap.get(file) ?? 1,
      exclusive: (file) => file.startsWith('light') || file === 'heavy1.test.ts',
      label: 'exclusive sharded tests',
    }),
  );
  assert.deepEqual(exclusiveShards.flat().sort(), weightedFixtures);
  for (const files of exclusiveShards) {
    const owned = files.filter((file) => file.startsWith('light') || file === 'heavy1.test.ts');
    assert.ok(owned.length <= 1, `exclusive files share a shard: ${owned.join(', ')}`);
  }
  assert.throws(
    () =>
      selectTests(['a.test.ts', 'b.test.ts', 'c.test.ts'], {
        shard: '1/2',
        weight: () => 1,
        exclusive: () => true,
      }),
    /More exclusive test files than 2 shards/,
  );
  globalThis.__ashfoxDiscoverySentinel = [];
  requireTests(selectTests(discovered, { label: 'contract tests' }));
  assert.deepEqual(
    globalThis.__ashfoxDiscoverySentinel,
    ['nested', 'root'],
    'runner contract executes nested tests in discovered order',
  );
  delete globalThis.__ashfoxDiscoverySentinel;
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

console.log('test discovery contract ok');
require('./runner.test');

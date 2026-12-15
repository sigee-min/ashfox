'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  shardQueue,
  cliBatches,
  isPoolSubject,
  discoverTests,
  parseShardSpec,
  requireTests,
  selectTests,
} = require('./discovery');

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
  const pool = path.join(root, 'build.test.ts');
  const marked = path.join(nested, 'marker.test.ts');
  fs.writeFileSync(pool, '// @exclusive-cpu\n');
  fs.writeFileSync(marked, "import 'node:path';\n// @exclusive-cpu\n");
  const split = (files) =>
    [1, 2, 3, 4].map((index) =>
      shardQueue(files, { index, total: 4 }, (file) => path.relative(root, file), isPoolSubject),
    );
  assert.deepEqual(split([]), [[], [], [], []]);
  const third = path.join(root, 'z.test.ts');
  fs.writeFileSync(third, '');
  const uneven = [pool, marked, first, second, pool, third];
  assert.deepEqual(split(uneven), [[pool, second], [marked, first], [third], []]);
  assert.deepEqual(split([...uneven].reverse()), split(uneven));
  const subject = path.join(root, 'perfcaching.test.ts');
  assert.deepEqual(
    [...cliBatches([first, pool, second, subject])],
    [[pool], [subject], [first, second]],
  );
  assert.deepEqual([...cliBatches([pool])], [[pool]]);
  assert.deepEqual([...cliBatches([first, second])], [[first, second]]);
  const shardFixtures = Array.from({ length: 64 }, (_, i) => i + '.test.ts').sort();
  const combinedShards = [1, 2, 3, 4].flatMap((index) =>
    selectTests(shardFixtures, { shard: { index, total: 4 }, label: 'sharded tests' }),
  );
  assert.deepEqual(
    combinedShards.slice().sort(),
    shardFixtures,
    'union across shards matches full sorted test set with no gaps or duplicates',
  );
  assert.throws(
    () => selectTests([], { shard: '2/4', label: 'sharded tests' }),
    /No sharded tests selected for shard 2\/4/,
    'rejects empty shard selection',
  );
  for (const index of [1, 2, 3, 4]) {
    const shard = { index, total: 4 };
    assert.deepEqual(
      selectTests([...shardFixtures].reverse(), { shard }),
      selectTests(shardFixtures, { shard }),
    );
  }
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

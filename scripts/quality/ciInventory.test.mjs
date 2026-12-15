import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  needsSuites,
  affected,
  discoveredIds,
  shardUnits,
  readCaptureGroups,
} from './ciInventory.mjs';
import { isStandard, requirements } from './ciTiers.mjs';
import discovery from '../tests/discovery.js';
const engine = 'packages/engine-core',
  cli = 'apps/cli';
const all = affected(null);
assert.deepEqual(affected([]), new Set());
assert.deepEqual(affected(['apps/site/src/page.js']), new Set(['apps/site']));
assert.deepEqual(affected(['packages/internal-contracts/src/shared.ts']), all);
for (const file of [
  'package-lock.json',
  'scripts/quality/check.js',
  '.github/workflows/ci.yml',
  'unknown',
  'apps/cli/package.json',
])
  assert.deepEqual(affected([file]), all);
for (const paths of [
  [engine + '/tests/deleted.test.ts'],
  ['apps/site/old.ts', engine + '/src/new.ts'],
]) {
  const selected = affected(paths);
  assert.ok(selected.has(cli) && selected.has(engine), paths.join(','));
}
for (const root of discovery.integrationRoots) {
  for (const path of ['/tests/example.test.ts', '/src/image.ts']) {
    const selected = affected([root + path]);
    assert.ok(selected.has(cli) && !selected.has(engine));
    assert.equal(needsSuites(selected), true);
    if (root === cli) assert.deepEqual(selected, new Set([cli]));
  }
}
assert.equal(needsSuites(affected(['apps/site/src/page.js'])), false);
const list = (runner, args, tier) =>
  JSON.parse(
    execFileSync(process.execPath, [runner + '/run.js', ...args, '--list'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        ASHFOX_TEST_TIER: tier,
        ASHFOX_TEST_SHARD: '',
        ASHFOX_CAPTURE_GROUP: '',
        ASHFOX_TEST_FILES: '',
      },
    }),
  );
const ids = discoveredIds();
const captures = list(cli, ['capture'], 'nightly');
for (const file of Object.values(readCaptureGroups()))
  assert.ok(captures.includes('apps/cli/tests/integration/' + file));
for (const tier of ['standard', 'nightly']) {
  const expected = ids.filter((id) => tier === 'nightly' || isStandard(id));
  const actual = [];
  for (const i of [1, 2, 3]) {
    const spec = i + '/3';
    const job = shardUnits(spec, tier);
    const args = ['--shard', spec];
    assert.deepEqual(list(engine, args, tier), job.engine);
    assert.deepEqual(list(cli, ['default', ...args], tier), job.cli);
    const members = [...job.engine, ...job.cli, ...job.capture.map((id) => '#' + id)];
    const shard = discovery.parseShardSpec(spec);
    const queue = discovery.shardQueue([...expected].reverse(), shard);
    assert.deepEqual(
      queue.filter((id) => id.startsWith(engine + '/')),
      job.engine,
    );
    assert.deepEqual(
      queue.filter((id) => discovery.integrationRoots.some((root) => id.startsWith(root + '/'))),
      job.cli,
    );
    assert.deepEqual(
      [...expected]
        .reverse()
        .filter((id) => createHash('sha256').update(id).digest().readUInt32BE(0) % 3 === i - 1)
        .sort(),
      members.sort(),
    );
    assert.deepEqual(shardUnits(spec, tier, false), { engine: [], cli: [], capture: [] });
    actual.push(...members);
    console.log(
      tier,
      spec,
      job.engine.length,
      job.cli.length,
      job.capture.length,
      requirements(job),
    );
  }
  assert.deepEqual(actual.sort(), expected.sort());
}

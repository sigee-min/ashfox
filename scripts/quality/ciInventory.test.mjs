import { globSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { needsSuites, affected, shardStratum, shardUnits, unitWeight } from './ciInventory.mjs';
import { isStandard, requirements } from './ciTiers.mjs';
import discovery from '../tests/discovery.js';
import groups from '../../apps/cli/tests/integration/captureGroups.json' with { type: 'json' };
import tiers from '../config/ci-tiers.json' with { type: 'json' };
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
const list = (runner, args, tier, files = '') =>
  JSON.parse(
    execFileSync(process.execPath, [runner + '/run.js', ...args, '--list'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        ASHFOX_TEST_TIER: tier,
        ASHFOX_TEST_SHARD: '',
        ASHFOX_CAPTURE_GROUP: '',
        ASHFOX_TEST_FILES: files,
      },
    }),
  );
// Listed without the runner discovery, so that a unit it loses is noticed here.
const captureFiles = Object.values(groups).map((file) => cli + '/tests/integration/' + file);
const listed = (roots) =>
  globSync(roots.map((root) => root + '/tests/**/*.test.ts')).map((file) =>
    file.replaceAll(path.sep, '/'),
  );
const expectedUnits = [
  ...listed([engine]).map((id) => ({ kind: 'engine', id })),
  ...listed([cli, 'packages/asset-build', 'packages/render-core'])
    .filter((id) => !captureFiles.includes(id))
    .map((id) => ({ kind: 'cli', id })),
  ...Object.keys(groups).map((id) => ({ kind: 'capture', id })),
];
const captures = list(cli, ['capture'], 'nightly');
for (const file of captureFiles) assert.ok(captures.includes(file));
const dir = mkdtempSync(path.join(tmpdir(), 'ashfox-inventory-'));
const manifest = path.join(dir, 'files.json');
const checkRunner = (runner, files, tier) => {
  writeFileSync(manifest, JSON.stringify(files));
  assert.deepEqual(list(runner, runner === cli ? ['default'] : [], tier, manifest), files);
};
const verify = (tier, total) => {
  const units = expectedUnits.filter(({ id }) => tier === 'nightly' || isStandard(id));
  const expected = units.map(({ id }) => id);
  const actual = [];
  const seen = new Set();
  const isolatedAt = {};
  assert.deepEqual(
    [...list(engine, [], tier), ...list(cli, ['default'], tier)].sort(),
    units
      .filter(({ kind }) => kind !== 'capture')
      .map(({ id }) => id)
      .sort(),
  );
  const maxHeavy = Math.ceil(tiers.heavy.length / total);
  for (let i = 1; i <= total; i++) {
    const spec = i + '/' + total;
    const job = shardUnits(spec, tier);
    checkRunner(engine, job.engine, tier);
    checkRunner(cli, job.cli, tier);
    const members = [...job.engine, ...job.cli, ...job.capture];
    assert.equal(new Set(members).size, members.length, `dup in ${tier} ${spec}`);
    for (const id of members) {
      assert.ok(!seen.has(id), `overlap in ${tier}: ${id}`);
      seen.add(id);
      if (/studiorig|worldshot/.test(id)) isolatedAt[path.basename(id)] = i;
    }
    assert.ok(job.engine.filter((id) => discovery.isHeavyEngine(id)).length <= maxHeavy);
    const q = (list) =>
      discovery.shardQueue(list, { index: i, total }, ({ id }) => id, shardStratum, unitWeight);
    assert.deepEqual(q([...units].reverse()), q(units));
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
  assert.equal(actual.length, expected.length);
  assert.deepEqual(actual.sort(), expected.sort());
  assert.notEqual(isolatedAt['studiorig.test.ts'], isolatedAt['worldshot.test.ts']);
  assert.ok(['studiorig.test.ts', 'worldshot.test.ts'].every((f) => discovery.isPoolSubject(f)));
};
try {
  verify('standard', 4);
  verify('nightly', 3);
  assert.deepEqual(
    [...discovery.cliBatches(['a', 'b', 'c'], (id) => id === 'b')],
    [['b'], ['a', 'c']],
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}

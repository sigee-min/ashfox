import { globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { needsSuites, affected, measuredTimes, shardUnits, spread } from './ciInventory.mjs';
import { isTestedRun, NATIVE_STEP } from './ciInventory.mjs';
import { isStandard, requirements } from './ciTiers.mjs';
import discovery from '../tests/discovery.js';
import groups from '../../apps/cli/tests/integration/captureGroups.json' with { type: 'json' };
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
  assert.deepEqual(
    [...list(engine, [], tier), ...list(cli, ['default'], tier)].sort(),
    units
      .filter(({ kind }) => kind !== 'capture')
      .map(({ id }) => id)
      .sort(),
  );
  for (let i = 1; i <= total; i++) {
    const spec = i + '/' + total;
    const job = shardUnits(spec, tier);
    // A job skips an empty phase, as the shard of the native set-up has.
    if (job.engine.length) checkRunner(engine, job.engine, tier);
    if (job.cli.length) checkRunner(cli, job.cli, tier);
    const members = [...job.engine, ...job.cli, ...job.capture];
    assert.equal(new Set(members).size, members.length, `dup in ${tier} ${spec}`);
    for (const id of members) {
      assert.ok(!seen.has(id), `overlap in ${tier}: ${id}`);
      seen.add(id);
    }
    assert.deepEqual(spread([...units].reverse(), total), spread(units, total));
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
  assert.ok(['studiorig.test.ts', 'worldshot.test.ts'].every((f) => discovery.isPoolSubject(f)));
};
// Longest first; the native file counts with its set-up, an unmeasured file with the default.
const table = { tools: { native: ['n'] }, setupSeconds: { native: 50 }, defaultSeconds: 7 };
const weights = { a: 40, b: 30, c: 20, n: 10 };
const deal = (together) =>
  spread(
    ['a', 'b', 'c', 'n', 'new'].map((id) => ({ id })),
    3,
    { ...table, weights, together },
  ).map(({ seconds, units }) => [seconds, ...units.map(({ id }) => id)]);
assert.deepEqual(deal([]), [
  [60, 'n'],
  [47, 'a', 'new'],
  [50, 'b', 'c'],
]);
// Files that share a compiled world stay on one shard.
assert.deepEqual(deal([['a', 'new']]), [
  [60, 'n'],
  [47, 'a', 'new'],
  [50, 'b', 'c'],
]);
assert.deepEqual(deal([['a', 'b']]), [
  [70, 'a', 'b'],
  [60, 'n'],
  [27, 'c', 'new'],
]);
const timing = (ms) => 'Standard timing {"id":"apps/x.test.ts","elapsedMs":' + ms + '}\n';
const wire = (at, step) => '2027-01-01T00:' + at + '.5Z ##[group]Run ' + step + '\n';
assert.deepEqual(
  measuredTimes(
    [
      wire('00:00', 'bash .github/scripts/native-wire.sh "4"') +
        wire('09:00', 'echo') +
        timing(8000),
    ],
    new Set(['apps/x.test.ts']),
  ),
  { weights: { 'apps/x.test.ts': 2 }, setupSeconds: { native: 540 } },
);
// A main push takes over a result only when nothing about it is in doubt.
assert.ok(readFileSync('.github/workflows/ci.yml', 'utf8').includes('- name: ' + NATIVE_STEP));
const run = { event: 'pull_request', conclusion: 'success', path: '.github/workflows/ci.yml' };
Object.assign(run, { head_repository: { full_name: 'o/r' }, head_commit: { tree_id: 't' } });
const step = { name: NATIVE_STEP, conclusion: 'success' };
const job = { name: 'quality', conclusion: 'success', steps: [step] };
const record = { run, behindBy: 0, jobs: [job] };
const pushed = { repo: 'o/r', tree: 't', changed: ['apps/cli/x'], checks: ['quality'] };
assert.equal(isTestedRun(record, pushed), true);
for (const [changedRecord, changedPush] of [
  [{ run: { ...run, event: 'push' } }],
  [{ run: { ...run, conclusion: 'failure' } }],
  [{ run: { ...run, path: '.github/workflows/nightly.yml' } }],
  [{ run: { ...run, head_repository: { full_name: 'fork/r' } } }],
  [{ run: { ...run, head_commit: { tree_id: 'other' } } }],
  [{ behindBy: 1 }],
  [{ jobs: [{ ...job, conclusion: 'skipped' }] }],
  [{ jobs: [{ ...job, steps: [{ ...step, conclusion: 'skipped' }] }] }],
  [{}, { checks: ['quality', 'static'] }],
  [{}, { changed: ['.github/workflows/ci.yml'] }],
])
  assert.equal(isTestedRun({ ...record, ...changedRecord }, { ...pushed, ...changedPush }), false);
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

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import unitTimings from '../tests/unitTimings.js';
import {
  UNIT_BUDGET_MS,
  fixtureLines,
  formatReport,
  mergeTimings,
  overlayTimings,
  readShardTimings,
  runBudget,
} from './ciTimings.mjs';

const { median, readTimingManifest, timingWeight, poolSize } = unitTimings;

// The checked-in manifest is well-formed, and no measured unit is already over budget.
const manifest = readTimingManifest();
for (const suite of ['engine-core', 'cli']) {
  assert.ok(manifest.suites[suite], `timing manifest must carry suite ${suite}`);
  for (const [unit, ms] of Object.entries(manifest.suites[suite])) {
    assert.ok(Number.isFinite(ms) && ms >= 0, `${unit} has a numeric duration`);
    assert.ok(ms <= UNIT_BUDGET_MS.block, `${unit} (${ms} ms) exceeds its unit budget`);
  }
}

// Weights are measured durations; an unmeasured unit weighs the suite median.
assert.equal(median([5, 1, 3]), 3);
assert.equal(median([4, 1, 3, 2]), 2.5);
assert.equal(median([]), 1);
const fixture = {
  version: 1,
  suites: { s: { 'a.test.ts': 10, 'b.test.ts': 30, 'c.test.ts': 20 } },
};
const weight = timingWeight('s', fixture);
const repo = path.resolve(import.meta.dirname, '..', '..');
assert.equal(weight(path.join(repo, 'b.test.ts')), 30);
assert.equal(weight(path.join(repo, 'new.test.ts')), 20);
assert.throws(() => timingWeight('missing', fixture), /missing suite/);
assert.equal(poolSize('', 64 * 1024 ** 3), os.availableParallelism());
assert.equal(poolSize('3'), 3);
assert.throws(() => poolSize('0'), /Invalid --jobs/);

const budgetInputs = (eventName, changedFiles, suites = {}) => ({
  eventName,
  changedFiles,
  manifest: { version: 1, suites },
});
const verdict = (records, inputs) => {
  const lines = [];
  let error = '';
  try {
    runBudget(records, inputs, (line) => lines.push(line));
  } catch (caught) {
    error = caught.message;
  }
  return { lines, error };
};
const warnings = (result) => result.lines.filter((line) => line.startsWith('::warning'));
const errors = (result) => result.lines.filter((line) => line.startsWith('::error'));

// PRs #886–#889 measured these unmodified units well over their seeds under contention.
const worker = 'apps/cli/tests/integration/workerreply.test.ts';
const capture = 'apps/cli/tests/integration/capture.test.ts';
const metro = `${capture}#metro-night`;
const world = 'packages/engine-core/tests/program/worldz3thorn.test.ts';
const samples = [
  { suite: 'cli', slot: 'tests-1-cli', units: { [worker]: 140_000, [metro]: 140_000 } },
  { suite: 'engine-core', slot: 'tests-2-engine', units: { [world]: 140_000 } },
];
const seeds = {
  cli: { [worker]: 39_000, [metro]: 49_000 },
  'engine-core': { [world]: 84_000 },
};
const untouched = verdict(samples, budgetInputs('pull_request', ['README.md'], seeds));
assert.equal(untouched.error, '');
assert.deepEqual(errors(untouched), []);
assert.equal(warnings(untouched).length, 3);
for (const [index, [unit, seed]] of [
  [worker, 39],
  [metro, 49],
  [world, 84],
].entries()) {
  assert.ok(
    warnings(untouched)[index].includes(
      `${unit} took 140.0 s (seed ${seed}.0 s, limit 120 s, untouched by PR)`,
    ),
  );
}
for (const [changedFile, blockedUnit] of [
  [worker, worker],
  [capture, metro],
  [world, world],
]) {
  const touched = verdict(samples, budgetInputs('pull_request', [changedFile], seeds));
  assert.match(touched.error, /^1 test unit\(s\) exceed/);
  assert.equal(errors(touched).length, 1);
  assert.ok(errors(touched)[0].includes(blockedUnit));
  assert.equal(warnings(touched).length, 2);
}

// Fixture ownership is exact: the SDK fixture files belong to the atomic test,
// not its similarly named neighbor. Shared helpers and prefix collisions do not attribute.
const atomic = 'packages/engine-core/tests/project/sdkarmoratomic.test.ts';
const armor = 'packages/engine-core/tests/project/sdkarmor.test.ts';
const parser = 'packages/engine-core/tests/program/asset/parser.test.ts';
const fixtureSamples = [
  { suite: 'engine-core', units: { [atomic]: 140_000, [armor]: 140_000, [parser]: 140_000 } },
];
for (const [changed, owner] of [
  ['packages/engine-core/tests/project/fixtures/sdkarmor/armor.gd', atomic],
  ['packages/engine-core/tests/project/fixtures/sdkarmor/ArmorTests.cs', atomic],
  ['packages/engine-core/tests/program/asset/parserfixture.ts', parser],
]) {
  const result = verdict(fixtureSamples, budgetInputs('pull_request', [changed]));
  assert.match(result.error, /^1 test unit\(s\) exceed/);
  assert.equal(errors(result).length, 1);
  assert.ok(errors(result)[0].includes(owner));
  assert.equal(warnings(result).length, 2);
}
for (const changed of [
  'packages/engine-core/tests/project/fixtures/sdkarmor-other/armor.gd',
  'packages/engine-core/tests/project/sdkarmoratomic.test.ts.bak',
  'packages/engine-core/tests/project/workspace/fixtures.ts',
]) {
  assert.equal(verdict(fixtureSamples, budgetInputs('pull_request', [changed])).error, '');
}

// Main compares the updated persisted average (including its integer rounding), not the
// contended sample. A second sustained sample of 140 s crosses the limit from an 84 s seed.
const worldSamples = samples.slice(1);
const firstPush = budgetInputs('push', null, seeds);
const firstResult = verdict(worldSamples, firstPush);
assert.equal(firstResult.error, '');
assert.match(warnings(firstResult)[0], /140\.0 s \(seed 84\.0 s, updated average 112\.0 s/);
const persisted = mergeTimings(firstPush.manifest, worldSamples);
assert.equal(persisted.suites['engine-core'][world], 112_000);
const secondResult = verdict(worldSamples, { ...firstPush, manifest: persisted });
assert.match(secondResult.error, /^1 test unit\(s\) exceed/);
assert.match(errors(secondResult)[0], /updated average 126\.0 s/);
for (const [seed, passes] of [
  [100_000, true],
  [100_001, false],
]) {
  const inputs = budgetInputs('push', null, { 'engine-core': { [world]: seed } });
  const next = mergeTimings(inputs.manifest, worldSamples).suites['engine-core'][world];
  assert.equal(next, passes ? 120_000 : 120_001);
  assert.equal(verdict(worldSamples, inputs).error === '', passes);
}
// A unit's instantaneous sample can be at the limit while the prior average still blocks.
assert.notEqual(
  verdict(
    [{ suite: 's', units: { a: 120_000 } }],
    budgetInputs('push', null, { s: { a: 120_002 } }),
  ).error,
  '',
);
// PR target and limit are both strictly greater-than comparisons.
const boundary = verdict(
  [{ suite: 's', units: { a: 90_000, b: 90_001, c: 120_000, d: 120_001 } }],
  budgetInputs('pull_request', ['a', 'b', 'c', 'd']),
);
assert.equal(warnings(boundary).length, 2);
assert.equal(errors(boundary).length, 1);
assert.match(errors(boundary)[0], /d took/);
assert.match(boundary.error, /^1 test unit\(s\) exceed/);
assert.equal(verdict(samples, budgetInputs('pull_request', [], seeds)).error, '');
assert.match(
  verdict(samples, budgetInputs('pull_request', null, seeds)).error,
  /requires the classifier changed-file list/,
);
assert.match(verdict(samples, budgetInputs('', [], seeds)).error, /requires ASHFOX_CI_EVENT/);

// Parity (#522): every record meets the same 120 s gate; a blocked record checked first
// never hides an over-budget unit in a later one (tests-4-cli once masked tests-4-engine).
const parityLog = [];
assert.throws(
  () =>
    runBudget(
      [
        { slot: 'tests-4-cli', units: { first: 132_746 } },
        { slot: 'tests-4-engine', units: { later: 145_139, ok: 1_000 } },
        { slot: 'tests-4-capture', units: { fine: 2_000 } },
      ],
      budgetInputs('pull_request', ['first', 'later']),
      (line) => parityLog.push(line),
    ),
  /^Error: 2 test unit\(s\) exceed their budget/,
);
assert.deepEqual(
  parityLog.filter((line) => line.startsWith('::error')).map((line) => line.split('::')[2]),
  [
    'first took 132.7 s (seed unavailable, limit 120 s)',
    'later took 145.1 s (seed unavailable, limit 120 s)',
  ],
);
assert.ok(parityLog.includes('unit budget ok: 1 units in tests-4-capture'));
assert.doesNotThrow(() =>
  runBudget([{ slot: 'x', units: { a: 120_000 } }], budgetInputs('pull_request', ['a']), () => {}),
);

// Shared fixture compile and wait are reported per unit, beside (and inside) its wall time.
const fixtureRecord = {
  units: { a: 60_000, b: 30_000 },
  fixtures: {
    b: { compileMs: 0, compileCpuMs: 0, waitMs: 9_000, loadMs: 200 },
    a: { compileMs: 20_000, compileCpuMs: 19_000, waitMs: 0, loadMs: 0 },
  },
};
assert.deepEqual(fixtureLines(fixtureRecord), [
  'fixture a: compile 20.0 s (CPU 19.0 s), wait 0.0 s, load 0.0 s of 60.0 s',
  'fixture b: compile 0.0 s (CPU 0.0 s), wait 9.0 s, load 0.2 s of 30.0 s',
]);
assert.deepEqual(fixtureLines({ units: {} }), []);

// Merge averages re-measured units, adds new ones, keeps unmeasured ones, prunes deleted files.
const merged = mergeTimings(
  { version: 1, suites: { s: { keep: 10, both: 100, gone: 5 } } },
  [{ suite: 's', units: { both: 200, fresh: 7, 'cap.test.ts#g1': 9 } }],
  (unit) => unit !== 'gone',
);
assert.deepEqual(merged, {
  version: 1,
  suites: { s: { both: 150, 'cap.test.ts#g1': 9, fresh: 7, keep: 10 } },
});

// Reports read every shard record and compute spread per shard kind.
const dir = mkdtempSync(path.join(os.tmpdir(), 'ashfox-timings-'));
try {
  const shard = (slot, wallMs, units) => ({
    suite: 's',
    slot,
    wallMs,
    cpus: 4,
    cpuUtilization: 0.8,
    units,
  });
  writeFileSync(
    path.join(dir, 'a.json'),
    JSON.stringify(shard('engine-1-of-2', 100_000, { x: 90_000 })),
  );
  writeFileSync(
    path.join(dir, 'b.json'),
    JSON.stringify({
      ...shard('engine-2-of-2', 80_000, { y: 70_000 }),
      fixtures: {
        y: { compileMs: 5_000, compileCpuMs: 4_000, waitMs: 0, loadMs: 0 },
      },
    }),
  );
  const records = readShardTimings(dir);
  assert.equal(records.length, 2);
  const report = formatReport(records);
  assert.match(report, /\| `x` \| 90\.0 s \|/);
  assert.match(report, /- fixture y: compile 5\.0 s \(CPU 4\.0 s\)/);
  assert.match(report, /- engine: 2 shards, spread 20%, mean CPU 80%/);
  assert.deepEqual(readShardTimings(path.join(dir, 'absent')), []);

  // Parity: the budget gives the same verdicts for a downloaded artifact tree (nested
  // per-shard directories) as for the same records passed one by one.
  const budgetRecords = [
    { slot: 'tests-1-engine', units: { slow: 95_000, fast: 1_000 } },
    { slot: 'tests-2-engine', units: { overA: 121_000, overB: 125_000 } },
  ];
  const budgetDir = path.join(dir, 'budget');
  const nested = budgetRecords.map((record, index) => {
    const shardDir = path.join(budgetDir, `timings-tests-${index + 1}-a10`);
    mkdirSync(shardDir, { recursive: true });
    const file = path.join(shardDir, `shard-${index}.json`);
    writeFileSync(file, JSON.stringify(record));
    return file;
  });
  const superseded = path.join(budgetDir, 'timings-tests-1-a2');
  mkdirSync(superseded);
  writeFileSync(path.join(superseded, 'old.json'), JSON.stringify({ slot: 'old' }));
  const parityInputs = budgetInputs('pull_request', ['overA', 'overB']);
  assert.deepEqual(readShardTimings(budgetDir), budgetRecords);
  assert.deepEqual(
    verdict(readShardTimings(budgetDir), parityInputs),
    verdict(budgetRecords, parityInputs),
  );
  // Exercise the actual prepare output and tests-job budget inputs, not a second diff detector.
  const githubOutput = path.join(dir, 'detected.txt');
  const detector = spawnSync(
    process.execPath,
    [
      path.join(import.meta.dirname, 'classifyCiChanges.mjs'),
      '--event',
      'pull_request',
      '--files',
      'overA,overB',
      '--github-output',
      githubOutput,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(detector.status, 0, detector.stderr);
  const changedFiles = readFileSync(githubOutput, 'utf8')
    .split('\n')
    .find((line) => line.startsWith('changed_files='))
    .slice('changed_files='.length);
  assert.deepEqual(JSON.parse(changedFiles), parityInputs.changedFiles);
  const cli = (eventName, files, ...targets) =>
    spawnSync(
      process.execPath,
      [path.join(import.meta.dirname, 'ciTimings.mjs'), 'budget', ...targets],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          ASHFOX_CI_EVENT: eventName,
          ASHFOX_CI_CHANGED_FILES: files,
        },
      },
    );
  const fromDir = cli('pull_request', changedFiles, budgetDir);
  const fromFiles = cli('pull_request', changedFiles, ...nested);
  assert.equal(fromDir.status, 1);
  assert.match(fromDir.stderr, /2 test unit\(s\) exceed their budget/);
  assert.deepEqual(
    [fromFiles.status, fromFiles.stdout, fromFiles.stderr],
    [fromDir.status, fromDir.stdout, fromDir.stderr],
  );
  assert.equal(cli('pull_request', changedFiles, nested[0]).status, 0);
  const missingDiff = cli('pull_request', 'null', nested[0]);
  assert.equal(missingDiff.status, 1);
  assert.match(missingDiff.stderr, /requires the classifier changed-file list/);

  // The main command reads the same timing manifest as merge. Choose a sample
  // exactly at the average boundary and one millisecond beyond it.
  const worldRecord = path.join(dir, 'world.json');
  const boundarySample = 2 * UNIT_BUDGET_MS.block - manifest.suites['engine-core'][world];
  for (const delta of [0, 1]) {
    writeFileSync(
      worldRecord,
      JSON.stringify({
        suite: 'engine-core',
        slot: 'tests-2-engine',
        units: { [world]: boundarySample + delta },
      }),
    );
    const result = cli('push', 'null', worldRecord);
    assert.equal(result.status, delta, result.stderr);
    assert.match(result.stdout, /updated average/);
  }

  // Overlay: valid cached telemetry overrides matching test files, preserves tracked entries
  // missing from restore, ignores invalid telemetry values, and keeps absent units missing.
  const tracked = {
    version: 1,
    suites: {
      'engine-core': { 'a.test.ts': 100, 'b.test.ts': 200 },
      cli: { 'c.test.ts': 300 },
    },
  };
  const telemetry = {
    version: 1,
    suites: {
      'engine-core': {
        'a.test.ts': 450,
        'bad-neg.test.ts': -1,
        'bad-nan.test.ts': Number.NaN,
        'bad-str.test.ts': '999',
        'deleted.test.ts': 50,
      },
    },
  };
  const live = new Set(['a.test.ts', 'b.test.ts', 'c.test.ts', 'bad-neg.test.ts']);
  const overlaid = overlayTimings(tracked, telemetry, (unit) => live.has(unit));
  assert.deepEqual(overlaid, {
    version: 1,
    suites: {
      'engine-core': { 'a.test.ts': 450, 'b.test.ts': 200 },
      cli: { 'c.test.ts': 300 },
    },
  });
  // Missing or corrupt telemetry falls back to tracked seeds without inventing missing units.
  assert.deepEqual(
    overlayTimings(tracked, null, (unit) => live.has(unit)),
    tracked,
  );
  assert.deepEqual(
    overlayTimings(tracked, { version: 2, suites: { 'engine-core': { 'a.test.ts': 999 } } }, (u) =>
      live.has(u),
    ),
    tracked,
  );
  assert.equal('unmeasured.test.ts' in overlaid.suites['engine-core'], false);

  // CLI overlay writes to --out without mutating tracked config/ci-test-timings.json.
  const overlayOut = path.join(dir, 'overlaid.json');
  const overlayRes = spawnSync(
    process.execPath,
    [
      path.join(import.meta.dirname, 'ciTimings.mjs'),
      'overlay',
      path.join(dir, 'missing-telemetry.json'),
      '--out',
      overlayOut,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(overlayRes.status, 0, overlayRes.stderr);
  assert.match(overlayRes.stdout, /tracked seeds only/);
  assert.deepEqual(readTimingManifest(overlayOut), readTimingManifest());
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log('ci timings tests ok');

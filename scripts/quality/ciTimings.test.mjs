import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import unitTimings from '../tests/unitTimings.js';
import {
  UNIT_BUDGET_MS,
  budgetViolations,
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

// Budget: over 120 s blocks; between 90 s and 120 s warns.
const record = {
  slot: 'engine-1-of-16',
  units: { fast: 1_000, slow: 95_000, stuck: 121_000 },
};
assert.deepEqual(budgetViolations(record), {
  blocked: [['stuck', 121_000]],
  slow: [['slow', 95_000]],
});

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
      (line) => parityLog.push(line),
    ),
  /^Error: 2 test unit\(s\) exceed their budget/,
);
assert.deepEqual(
  parityLog.filter((line) => line.startsWith('::error')).map((line) => line.split('::')[2]),
  ['first took 132.7 s (limit 120 s)', 'later took 145.1 s (limit 120 s)'],
);
assert.ok(parityLog.includes('unit budget ok: 1 units in tests-4-capture'));
assert.doesNotThrow(() => runBudget([{ slot: 'x', units: { a: 120_000 } }], () => {}));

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
  const verdict = (recs) => {
    const lines = [];
    let error = '';
    try {
      runBudget(recs, (line) => lines.push(line));
    } catch (caught) {
      error = caught.message;
    }
    return { lines, error };
  };
  assert.deepEqual(readShardTimings(budgetDir), budgetRecords);
  assert.deepEqual(verdict(readShardTimings(budgetDir)), verdict(budgetRecords));
  const cli = (...targets) =>
    spawnSync(
      process.execPath,
      [path.join(import.meta.dirname, 'ciTimings.mjs'), 'budget', ...targets],
      { encoding: 'utf8' },
    );
  const fromDir = cli(budgetDir);
  const fromFiles = cli(...nested);
  assert.equal(fromDir.status, 1);
  assert.match(fromDir.stderr, /2 test unit\(s\) exceed their budget/);
  assert.deepEqual(
    [fromFiles.status, fromFiles.stdout, fromFiles.stderr],
    [fromDir.status, fromDir.stdout, fromDir.stderr],
  );
  assert.equal(cli(nested[0]).status, 0);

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

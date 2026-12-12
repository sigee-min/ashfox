'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

/**
 * Measured per-unit test durations (ms), refreshed from `main` push runs by the ci.yml
 * `quality` job's timing steps. It is the only balancing input: `scripts/quality/ciPlan.mjs` packs
 * CI units into the `tests (k)` jobs by LPT over these durations (an unmeasured unit fails
 * the plan), and runners order their pool longest first; locally, a unit without an entry
 * weighs the suite median.
 */
const TIMING_MANIFEST = 'scripts/config/ci-test-timings.json';

const repoRelative = (file) => path.relative(REPO_ROOT, file).split(path.sep).join('/');

const timingManifest = (manifest) => {
  if (manifest?.version !== 1 || typeof manifest.suites !== 'object' || !manifest.suites) {
    throw new Error(
      `${TIMING_MANIFEST}: expected { version: 1, suites: { <suite>: { <unit>: ms } } }`,
    );
  }
  // Tracked seeds carry estimates before any successful main observations.
  const { history = {} } = manifest;
  if (!history || typeof history !== 'object' || Array.isArray(history)) {
    throw new Error(`${TIMING_MANIFEST}: expected a history map`);
  }
  return { ...manifest, history };
};

const readTimingManifest = (file = path.join(REPO_ROOT, TIMING_MANIFEST)) =>
  timingManifest(JSON.parse(fs.readFileSync(file, 'utf8')));

const median = (values) => {
  if (values.length === 0) return 1;
  const sorted = [...values].sort((left, right) => left - right);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/** LPT weight for one suite's test files: measured ms, or the suite median when unmeasured. */
const timingWeight = (suite, manifest = readTimingManifest(process.env.ASHFOX_CI_TIMINGS)) => {
  const units = manifest.suites[suite];
  if (!units) throw new Error(`${TIMING_MANIFEST}: missing suite "${suite}"`);
  const fallback = median(Object.values(units));
  return (file) => units[repoRelative(file)] ?? fallback;
};

/**
 * Peak resident set of one pool worker (a test file process or a static gate such as `tsc`)
 * measured on CI's 4-vCPU / 16 GiB runners, and the share of total memory pools may fill.
 */
const WORKER_PEAK_RSS_BYTES = 2 * 1024 ** 3;
const MEMORY_HEADROOM = 0.85;

/**
 * The single pool size for every runner and CI job pool: `--jobs` when given, otherwise every
 * available CPU, capped so the workers' measured peak RSS fits total memory with headroom.
 */
const poolSize = (raw, memoryBytes = os.totalmem()) => {
  if (!raw) {
    const memorySlots = Math.floor((memoryBytes * MEMORY_HEADROOM) / WORKER_PEAK_RSS_BYTES);
    return Math.max(1, Math.min(os.availableParallelism(), memorySlots));
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid --jobs value "${raw}"; expected positive integer.`);
  }
  return value;
};

const cpuTimes = () =>
  os.cpus().reduce(
    (acc, cpu) => {
      const { idle, ...busy } = cpu.times;
      const busyMs = Object.values(busy).reduce((sum, value) => sum + value, 0);
      return { busy: acc.busy + busyMs, total: acc.total + busyMs + idle };
    },
    { busy: 0, total: 0 },
  );

const FIXTURE_FIELDS = ['compileMs', 'compileCpuMs', 'waitMs', 'loadMs'];

/** A unit's fixture compile/wait/load ms, rounded; `undefined` when it touched no fixture. */
const roundFixture = (fixture) => {
  if (!fixture) return undefined;
  const rounded = Object.fromEntries(
    FIXTURE_FIELDS.map((field) => [field, Math.round(fixture[field] ?? 0)]),
  );
  return Object.values(rounded).some((ms) => ms > 0) ? rounded : undefined;
};

/**
 * Records per-unit wall time and machine CPU utilization for one runner invocation. When
 * `ASHFOX_TEST_TIMINGS_OUT` is set, `write()` emits the CI timing artifact for that shard.
 * `fixtures` reports each unit's share of shared fixture compiles separately; that time is
 * already inside the unit's wall time and counts toward its budget.
 */
const createTimingRecorder = (suite, unitSuffix = '') => {
  const started = Date.now();
  const cpuStart = cpuTimes();
  const units = {};
  const fixtures = {};
  return {
    unit: (file, ms, fixture) => {
      const unit = `${repoRelative(file)}${unitSuffix}`;
      units[unit] = Math.round(ms);
      const rounded = roundFixture(fixture);
      if (rounded) fixtures[unit] = rounded;
    },
    write: () => {
      const out = process.env.ASHFOX_TEST_TIMINGS_OUT;
      if (!out) return;
      const cpuEnd = cpuTimes();
      const total = cpuEnd.total - cpuStart.total;
      const record = {
        suite,
        slot: process.env.ASHFOX_TEST_SLOT || '',
        wallMs: Date.now() - started,
        cpus: os.availableParallelism(),
        cpuUtilization: total > 0 ? Number(((cpuEnd.busy - cpuStart.busy) / total).toFixed(3)) : 0,
        units,
        fixtures,
      };
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, `${JSON.stringify(record, null, 2)}\n`);
    },
  };
};

module.exports = Object.freeze({
  TIMING_MANIFEST,
  createTimingRecorder,
  median,
  poolSize,
  readTimingManifest,
  repoRelative,
  timingManifest,
  timingWeight,
});

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  UTILIZATION_TARGET,
  formatMeasurement,
  measureWindow,
  parseProcStat,
} from './ciCpuMeter.mjs';

const require = createRequire(import.meta.url);
const { runTasks } = require('./runParallelChecks.js');

// /proc/stat aggregate line: user nice system idle iowait irq softirq steal guest guest_nice.
const start = parseProcStat('cpu  100 0 50 800 50 0 0 0 0 0\ncpu0 1 0 0 0 0 0 0 0 0 0\n');
assert.deepEqual(start, {
  user: 100,
  nice: 0,
  system: 50,
  idle: 800,
  iowait: 50,
  irq: 0,
  softirq: 0,
  steal: 0,
});
assert.throws(() => parseProcStat('intr 1\n'), /missing aggregate cpu line/);

// Busy excludes idle and iowait; iowait is reported on its own as the I/O share.
const end = parseProcStat('cpu  900 0 100 850 150 0 0 0 0 0\n');
const window = measureWindow(start, end);
assert.equal(window.utilization, 850 / 1000);
assert.equal(window.iowait, 100 / 1000);
assert.equal(UTILIZATION_TARGET, 0.85);
assert.match(formatMeasurement('tests (1)', window, 300), /85\.0% busy over 300 s .*meets 85\.0%/);
assert.match(
  formatMeasurement(
    'site',
    measureWindow(start, parseProcStat('cpu  110 0 50 1800 50 0 0 0\n')),
    9,
  ),
  /below 85\.0% target/,
);

// The parallel-check pool honours `needs` and `when`, and fails dependents of a failure.
const task = (name, code, extra = {}) => ({
  name,
  cmd: process.execPath,
  args: ['-e', `process.exit(${code})`],
  ...extra,
});
const status = async (tasks, env = {}) =>
  Object.fromEntries((await runTasks(tasks, env)).map((result) => [result.name, result.code]));
assert.deepEqual(await status([task('build', 0), task('test', 0, { needs: ['build'] })]), {
  build: 0,
  test: 0,
});
assert.deepEqual(await status([task('build', 3), task('test', 0, { needs: ['build'] })]), {
  build: 3,
  test: 1,
});
assert.deepEqual(
  await status([
    task('build', 3, { when: (env) => env.BUILD === '1' }),
    task('test', 0, { needs: ['build'] }),
  ]),
  { test: 0 },
);
await assert.rejects(runTasks([task('test', 0, { needs: ['missing'] })], {}), /unknown task/);
console.log('ciCpuMeter tests ok');

import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * #516 utilization evidence: `start` snapshots the aggregate `/proc/stat` CPU line before a
 * job's work steps and `report` measures the work window since then. Busy time excludes idle
 * and iowait; iowait is reported separately as the I/O cause of any shortfall. The report
 * annotates a job under the target; the target is evidence, not a gate.
 */
export const UTILIZATION_TARGET = 0.85;

const FIELDS = ['user', 'nice', 'system', 'idle', 'iowait', 'irq', 'softirq', 'steal'];

export const parseProcStat = (text) => {
  const line = text.split('\n').find((entry) => /^cpu\s/.test(entry));
  if (!line) throw new Error('/proc/stat: missing aggregate cpu line');
  const values = line
    .trim()
    .split(/\s+/)
    .slice(1, FIELDS.length + 1)
    .map(Number);
  return Object.fromEntries(FIELDS.map((field, index) => [field, values[index] ?? 0]));
};

export const measureWindow = (start, end) => {
  const delta = Object.fromEntries(FIELDS.map((field) => [field, end[field] - start[field]]));
  const total = FIELDS.reduce((sum, field) => sum + delta[field], 0);
  const busy = total - delta.idle - delta.iowait;
  return {
    utilization: total > 0 ? busy / total : 0,
    iowait: total > 0 ? delta.iowait / total : 0,
    steal: total > 0 ? delta.steal / total : 0,
  };
};

const percent = (value) => `${(value * 100).toFixed(1)}%`;

export const formatMeasurement = (job, window, seconds) => {
  const verdict = window.utilization >= UTILIZATION_TARGET ? 'meets' : 'below';
  return (
    `CPU ${job}: ${percent(window.utilization)} busy over ${seconds.toFixed(0)} s of work ` +
    `(${verdict} ${percent(UTILIZATION_TARGET)} target; iowait ${percent(window.iowait)}, ` +
    `steal ${percent(window.steal)})`
  );
};

const snapshotPath = () => path.join(process.env.RUNNER_TEMP || '/tmp', 'ashfox-cpu-start.json');

const main = () => {
  const [command, job = 'job'] = process.argv.slice(2);
  const now = { at: Date.now(), stat: parseProcStat(readFileSync('/proc/stat', 'utf8')) };
  if (command === 'start') {
    writeFileSync(snapshotPath(), JSON.stringify(now));
    return;
  }
  if (command !== 'report') throw new Error('Usage: ciCpuMeter.mjs start | report <job>');
  const start = JSON.parse(readFileSync(snapshotPath(), 'utf8'));
  const window = measureWindow(start.stat, now.stat);
  const line = formatMeasurement(job, window, (now.at - start.at) / 1000);
  console.log(line);
  if (window.utilization < UTILIZATION_TARGET)
    console.log(`::notice title=CPU utilization::${line}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
};

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) main();

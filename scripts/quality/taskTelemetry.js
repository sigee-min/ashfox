'use strict';

const fs = require('node:fs');
const path = require('node:path');

const sortResults = (results) =>
  [...results].sort(
    (a, b) => (b.durationMs ?? 0) - (a.durationMs ?? 0) || a.name.localeCompare(b.name),
  );

const formatStatus = (e) =>
  e.status === 'skipped'
    ? `skipped (${e.skipReason || 'unspecified'})`
    : e.status || (e.code === 0 ? 'passed' : 'failed');

const formatTaskSummary = (results) => {
  const sorted = sortResults(results);
  const totalMs = sorted.reduce((sum, e) => sum + (e.durationMs ?? 0), 0);
  const rows = sorted.map(
    (e) =>
      `| ${e.name} | ${formatStatus(e)} | ${((e.durationMs ?? 0) / 1000).toFixed(2)} | ${e.code} |`,
  );
  return [
    '### Static tasks\n| Task | Status | Duration (s) | Exit |\n|---|---|---:|---:|',
    ...rows,
    `\n**Total task wall time:** ${(totalMs / 1000).toFixed(2)} s (${sorted.length} tasks)\n`,
  ].join('\n');
};

const writeTaskTelemetry = (groupName, results, env = process.env) => {
  if (env.ASHFOX_STATIC_TIMINGS_OUT) writeTimings(groupName, results, env);
  if (env.GITHUB_STEP_SUMMARY && groupName === 'static')
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${formatTaskSummary(results)}\n`, 'utf8');
};

const writeTimings = (groupName, results, env) => {
  const tasks = sortResults(results).map(({ name, status, skipReason, durationMs = 0, code }) => ({
    name,
    status: status || (code === 0 ? 'passed' : 'failed'),
    ...(skipReason ? { skipReason } : {}),
    durationMs,
    code,
  }));
  const totalDurationMs = tasks.reduce((sum, e) => sum + e.durationMs, 0);
  fs.mkdirSync(path.dirname(env.ASHFOX_STATIC_TIMINGS_OUT), { recursive: true });
  fs.writeFileSync(
    env.ASHFOX_STATIC_TIMINGS_OUT,
    `${JSON.stringify({ group: groupName, totalDurationMs, tasks }, null, 2)}\n`,
    'utf8',
  );
};

module.exports = Object.freeze({ formatTaskSummary, writeTaskTelemetry });

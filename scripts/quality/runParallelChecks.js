'use strict';
const { supervise, detached, groupEnv } = require('../tests/deadline');
const { spawn } = require('node:child_process');
const { GROUPS } = require('./ciGroups');
const path = require('node:path');
const { poolSize } = require('../tests/unitTimings');
const { formatTaskSummary, writeTaskTelemetry } = require('./taskTelemetry');
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const parseSelectedTasks = (parsed, known) => {
  if (parsed === undefined || parsed === 'all') return null;
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string'))
    throw new Error('staticTasks must be "all" or a JSON array of task names');
  const unknown = parsed.filter((name) => !known.has(name));
  if (unknown.length > 0)
    throw new Error(`staticTasks names unknown task(s): ${unknown.join(', ')}`);
  return new Set(parsed);
};

const makeResult = (name, status, code, extra = {}) => ({
  name,
  status,
  code,
  durationMs: 0,
  stdout: '',
  stderr: '',
  ...extra,
});
const skipResult = (name, skipReason) => makeResult(name, 'skipped', 0, { skipReason });
const failResult = (name, message) => makeResult(name, 'failed', 1, { stderr: `${message}\n` });

const resolveCommandArgs = (task, env) => {
  try {
    return { args: task.resolveArgs ? task.resolveArgs(env) : task.args };
  } catch (error) {
    return { error: `argument resolution failed: ${error.message}` };
  }
};

const runTask = (task, env, plan) =>
  new Promise((resolve) => {
    const startedAt = Date.now();
    const { args, error } = resolveCommandArgs(task, plan?.scope);
    if (error) return resolve(failResult(task.name, error));
    if (args && typeof args === 'object' && !Array.isArray(args)) {
      return resolve(
        typeof args.skip === 'string' && args.skip.length > 0
          ? skipResult(task.name, args.skip)
          : failResult(task.name, 'task argument resolution returned invalid skip'),
      );
    }
    if (!Array.isArray(args)) {
      return resolve(failResult(task.name, 'task argument resolution returned no command'));
    }
    const spawnArgs = task.bin ? [require.resolve(task.bin), ...args] : args;
    const child = spawn(task.cmd, spawnArgs, {
      detached: Boolean(plan) && detached,
      cwd: REPO_ROOT,
      env: plan ? { ...env, ...groupEnv } : env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
    const done = (code, signal, extraErr = '') =>
      resolve(
        makeResult(task.name, code === 0 ? 'passed' : 'failed', code, {
          signal,
          durationMs: Date.now() - startedAt,
          stdout,
          stderr: `${stderr}${extraErr}`,
        }),
      );
    if (plan) {
      const { budgets } = plan;
      supervise(child, task.name, budgets.block, (error) => done(1, 'SIGKILL', error.message));
    }
    child.on('error', (err) => done(1, undefined, `${err.message}\n`));
    child.on('close', (code, signal) => done(code ?? (signal ? 1 : 0), signal));
  });

const selectActiveTasks = (tasks, env, scope) => {
  const known = new Set(tasks.map((task) => task.name));
  const selected = parseSelectedTasks(scope?.staticTasks, known);
  const expected = [];
  const active = [];
  const skipped = new Map();
  const dropped = new Set();
  for (const task of tasks) {
    if (selected && !selected.has(task.name)) continue;
    if (task.when && !task.when(env)) {
      dropped.add(task.name);
      continue;
    }
    expected.push(task.name);
    const reason = task.skipReason ? task.skipReason(env) : null;
    if (reason) skipped.set(task.name, reason);
    else active.push(task);
  }
  const activeNames = new Set(active.map((task) => task.name));
  for (const task of active) {
    for (const need of task.needs ?? []) {
      if (!known.has(need)) throw new Error(`${task.name} needs unknown task ${need}`);
      if (!activeNames.has(need) && !dropped.has(need)) {
        throw new Error(`${task.name} requires missing prerequisite ${need}`);
      }
    }
  }
  return { expected, active, skipped, dropped };
};

const executeTask = async (task, env, plan, execTask) => {
  try {
    const result = await execTask(task, env, plan);
    return typeof result?.code === 'number'
      ? result
      : failResult(task.name, 'selected task never ran');
  } catch (error) {
    return failResult(task.name, String(error));
  }
};

const runTasks = async (tasks, env = process.env, execTask = runTask, plan) => {
  const { expected, active, skipped, dropped } = selectActiveTasks(tasks, env, plan?.scope);
  const state = new Map([
    ...[...dropped].map((name) => [name, 'passed']),
    ...[...skipped].map(([name]) => [name, 'skipped']),
  ]);
  const results = [...skipped].map(([name, reason]) => skipResult(name, reason));
  const pending = [...active];
  const cpus = poolSize('');
  let running = 0;
  await new Promise((resolve) => {
    const pump = () => {
      for (let i = 0; i < pending.length && running < cpus;) {
        const task = pending[i];
        const needs = (task.needs ?? []).map((need) => state.get(need));
        if (needs.some((status) => status === 'failed')) {
          pending.splice(i, 1);
          state.set(task.name, 'failed');
          results.push(failResult(task.name, 'dependency failed'));
          continue;
        }
        if (needs.some((status) => status !== 'passed')) {
          i += 1;
          continue;
        }
        pending.splice(i, 1);
        running += 1;
        executeTask(task, env, plan, execTask).then((recorded) => {
          running -= 1;
          state.set(task.name, recorded.code === 0 ? 'passed' : 'failed');
          results.push(recorded);
          pump();
        });
      }
      if (running > 0) return;
      for (const task of pending.splice(0))
        results.push(failResult(task.name, 'needs never passed'));
      resolve();
    };
    pump();
  });
  const recorded = new Map(results.map((result) => [result.name, result]));
  for (const name of expected) {
    const entry = recorded.get(name);
    if (!entry) results.push(failResult(name, 'selected task never ran'));
    else if (entry.status === 'skipped' && !entry.skipReason) {
      results.push(failResult(name, 'selected task skipped without reason'));
    }
  }
  return results;
};

const runGroup = async (groupName) => {
  const tasks = GROUPS[groupName];
  if (!tasks) throw new Error(`Unknown check group "${groupName}"`);
  let results = [];
  try {
    const plan = process.env.ASHFOX_CI_PLAN
      ? require('./ciContract.mjs').readPlan(process.env.ASHFOX_CI_PLAN)
      : null;
    results = await runTasks(tasks, process.env, runTask, plan);
  } finally {
    writeTaskTelemetry(groupName, results);
  }
  let failed = false;
  for (const res of results) {
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    if (res.code === 0) continue;
    failed = true;
    console.error(
      `[${res.name}] failed with exit ${res.code}${res.signal ? ` (${res.signal})` : ''}`,
    );
  }
  if (failed) process.exitCode = 1;
};

if (require.main === module) {
  runGroup(process.argv[2] || 'quality').catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}

module.exports = Object.freeze({
  formatTaskSummary,
  parseSelectedTasks,
  runTasks,
});

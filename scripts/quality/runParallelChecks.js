'use strict';
const { supervise, detached, groupEnv } = require('../tests/deadline');
const { spawn } = require('node:child_process');
const { GROUPS } = require('./ciGroups');
const path = require('node:path');
const { poolSize } = require('../tests/poolSize');
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const makeResult = (name, status, code, extra = {}) => ({
  name,
  status,
  code,
  durationMs: 0,
  stdout: '',
  stderr: '',
  ...extra,
});
const failResult = (name, message) => makeResult(name, 'failed', 1, { stderr: `${message}\n` });

const runTask = (task, env) =>
  new Promise((resolve) => {
    const startedAt = Date.now();
    const { args } = task;
    const spawnArgs = task.bin ? [require.resolve(task.bin), ...args] : args;
    const child = spawn(task.cmd, spawnArgs, {
      detached: Boolean(env.GITHUB_ACTIONS) && detached,
      cwd: REPO_ROOT,
      env: env.GITHUB_ACTIONS ? { ...env, ...groupEnv } : env,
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
    if (env.GITHUB_ACTIONS) {
      supervise(child, task.name, 120000, (error) => done(1, 'SIGKILL', error.message));
    }
    child.on('error', (err) => done(1, undefined, `${err.message}\n`));
    child.on('close', (code, signal) => done(code ?? (signal ? 1 : 0), signal));
  });

const executeTask = async (task, env, execTask) => {
  try {
    const result = await execTask(task, env);
    return typeof result?.code === 'number'
      ? result
      : failResult(task.name, 'selected task never ran');
  } catch (error) {
    return failResult(task.name, String(error));
  }
};

const runTasks = async (tasks, env = process.env, execTask = runTask) => {
  const state = new Map();
  const results = [];
  const known = new Set(tasks.map((task) => task.name));
  const pending = tasks.filter((task) => {
    for (const need of task.needs ?? [])
      if (!known.has(need)) throw new Error(task.name + ' needs unknown task ' + need);
    if (!task.when || task.when(env)) return true;
    state.set(task.name, 'passed');
    return false;
  });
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
        executeTask(task, env, execTask).then((recorded) => {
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
  return results;
};

const runGroup = async (groupName) => {
  const tasks = GROUPS[groupName];
  if (!tasks) throw new Error(`Unknown check group "${groupName}"`);
  const results = await runTasks(tasks);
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

module.exports = { runTasks };

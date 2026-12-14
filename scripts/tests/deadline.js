'use strict';
const { spawnSync } = require('node:child_process');

// Each deadline owns its process group, including deadlines inside another runner.
const detached = process.platform !== 'win32';
const running = new Set();
const abort = (signal) => {
  for (const child of running) killGroup(child);
  process.exit(signal === 'SIGINT' ? 130 : 143);
};
const track = (child) => {
  if (!running.size) {
    process.on('SIGINT', abort);
    process.on('SIGTERM', abort);
  }
  running.add(child);
  child.once('close', () => {
    running.delete(child);
    if (!running.size) {
      process.off('SIGINT', abort);
      process.off('SIGTERM', abort);
    }
  });
};
const killGroup = (child) => {
  if (!child.pid) return;
  if (!detached) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f']);
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch (error) {
    // Darwin can report EPERM for a group containing only exited children.
    if (
      process.platform === 'darwin' &&
      error.code === 'EPERM' &&
      (child.exitCode !== null || child.signalCode !== null)
    )
      return;
    if (error.code !== 'ESRCH') throw error;
  }
};

// Let nested supervisors cancel their own workers before forcing a blocked leader out.
const terminate = (child) => {
  if (!detached) return killGroup(child);
  // Signal the leader directly. Its exit listener reaps the group even if it was
  // already exiting when another worker failed.
  if (!child.kill('SIGTERM')) return;
  const force = setTimeout(() => child.kill('SIGKILL'), 250);
  child.once('exit', () => clearTimeout(force));
};

// The supervising process stays responsive even if the worker blocks synchronously.
const supervise = (child, id, ms, fail) => {
  if (!Number.isSafeInteger(ms) || ms <= 0) throw new Error('Invalid deadline for ' + id);
  if (!running.has(child)) {
    track(child);
    // Reap inherited descendants even if the leader exits first.
    if (detached) child.once('exit', () => killGroup(child));
  }
  const start = performance.now();
  const timer = setTimeout(() => {
    terminate(child);
    fail(
      new Error(
        id +
          ' timed out after ' +
          Math.round(performance.now() - start) +
          ' ms (budget ' +
          ms +
          ' ms)',
      ),
    );
  }, ms);
  const cancel = () => {
    clearTimeout(timer);
    child.off('close', cancel);
  };
  child.once('close', cancel);
  return cancel;
};
module.exports = { detached, terminate, supervise };

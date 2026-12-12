'use strict';
const { spawnSync } = require('node:child_process');

// A supervised phase already owns a process group. Keep its pooled workers
// and nested commands in that group so outer cancellation reaches them all.
const nested = process.env.ASHFOX_PHASE_GROUP === '1';
const detached = process.platform !== 'win32' && !nested;
const groupEnv = { ASHFOX_PHASE_GROUP: '1' };
const running = new Set();
const abort = (signal) => {
  for (const child of running) terminate(child);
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
const terminate = (child) => {
  if (!child.pid) return;
  if (nested && process.platform !== 'win32') {
    child.kill('SIGKILL');
    child.stdout?.destroy();
    child.stderr?.destroy();
    return;
  }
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

// The supervising process stays responsive even if the worker blocks synchronously.
const supervise = (child, id, ms, fail) => {
  if (!Number.isSafeInteger(ms) || ms <= 0) throw new Error('Invalid deadline for ' + id);
  if (!running.has(child)) {
    track(child);
    // Reap inherited descendants even if the leader exits first.
    if (detached) child.once('exit', () => terminate(child));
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
module.exports = { detached, terminate, supervise, groupEnv };

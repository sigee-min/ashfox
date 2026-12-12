'use strict';
const { spawnSync } = require('node:child_process');

const detached = process.platform !== 'win32';
const terminate = (child) => {
  if (!child.pid) return;
  if (!detached) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f']);
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
};

// The supervising process stays responsive even if the worker blocks synchronously.
const supervise = (child, id, ms, fail) => {
  if (!Number.isSafeInteger(ms) || ms <= 0) throw new Error('Invalid deadline for ' + id);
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

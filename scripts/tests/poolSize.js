'use strict';

const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

const repoRelative = (file) => path.relative(REPO_ROOT, file).split(path.sep).join('/');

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

module.exports = { repoRelative, poolSize };

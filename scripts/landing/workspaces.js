'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '../..');
const cli = path.resolve(__dirname, '../../apps/cli/dist/ashfox.cjs');

/** Ensures the standalone CLI bundle exists before compiling showcase workspaces. */
const ensureCliBuilt = (root = repoRoot) => {
  const target = path.join(root, 'apps/cli/dist/ashfox.cjs');
  if (fs.existsSync(target)) return target;
  execFileSync(process.execPath, [path.join(root, 'apps/cli/build.js')], {
    cwd: root,
    stdio: 'inherit',
  });
  return target;
};

/**
 * Single consolidated showcase workspace the landing catalog compiles.
 */
const listShowcaseWorkspaces = () => ['showcase/.ashfoxworkspace'];

const buildWorkspace = (temp, rel) =>
  new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [cli, 'build', path.join(temp, rel), '--json'],
      { cwd: temp, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const detail = stderr || (stdout ? stdout.slice(-1000) : '') || error.message;
          reject(new Error(`ashfox build ${rel} failed: ${detail}`));
        } else resolve(JSON.parse(stdout).result);
      },
    );
  });

const runWithConcurrency = async (items, limit, worker) => {
  const outcomes = new Array(items.length);
  let cursor = 0;
  const next = async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      try {
        outcomes[idx] = { status: 'fulfilled', value: await worker(items[idx], idx) };
      } catch (reason) {
        outcomes[idx] = { status: 'rejected', reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, next));
  return outcomes;
};

/**
 * Builds every workspace copied under `temp` with bounded concurrency (showcase first) and
 * merges export id -> output directory in workspace order; ids must be unique.
 */
const collectExportDirectories = async (workspaces, temp) => {
  ensureCliBuilt();
  // Run workspaces sequentially so each build's internal worker pool gets full CPU without thrashing.
  const settled = await runWithConcurrency(workspaces, 1, (rel) => buildWorkspace(temp, rel));
  const failure = settled.find((outcome) => outcome.status === 'rejected');
  if (failure) throw failure.reason;
  const results = settled.map((outcome) => outcome.value);
  const byId = new Map();
  const owner = new Map();
  workspaces.forEach((rel, index) => {
    for (const exp of results[index].exports) {
      if (byId.has(exp.id)) {
        throw new Error(`Export ${exp.id} is declared by both ${owner.get(exp.id)} and ${rel}`);
      }
      byId.set(exp.id, exp.directory);
      owner.set(exp.id, rel);
    }
  });
  return byId;
};

module.exports = { ensureCliBuilt, listShowcaseWorkspaces, collectExportDirectories };

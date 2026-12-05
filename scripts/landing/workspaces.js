'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const cli = path.resolve(__dirname, '../../apps/cli/dist/ashfox.cjs');

/**
 * Every workspace the landing catalog compiles: the main showcase plus one
 * per-game asset pack at showcase/packs/<pack>/.ashfoxworkspace. Packs keep
 * each workspace under the engine's per-workspace source and sound budgets.
 */
const listShowcaseWorkspaces = (root) => {
  const packsDir = path.join(root, 'showcase/packs');
  const packs = fs.existsSync(packsDir)
    ? fs
        .readdirSync(packsDir, { withFileTypes: true })
        .filter(
          (dirent) =>
            dirent.isDirectory() &&
            fs.existsSync(path.join(packsDir, dirent.name, '.ashfoxworkspace')),
        )
        .map((dirent) => `showcase/packs/${dirent.name}/.ashfoxworkspace`)
        .sort()
    : [];
  return ['showcase/.ashfoxworkspace', ...packs];
};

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

/**
 * Builds every workspace copied under `temp` concurrently and merges export id -> output
 * directory in workspace order; ids must be unique.
 */
const collectExportDirectories = async (workspaces, temp) => {
  // Settle every build before returning so callers never clean `temp` under a live child.
  const settled = await Promise.allSettled(workspaces.map((rel) => buildWorkspace(temp, rel)));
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

module.exports = { listShowcaseWorkspaces, collectExportDirectories };

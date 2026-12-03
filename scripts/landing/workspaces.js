'use strict';
const fs = require('node:fs');
const path = require('node:path');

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

/** Builds each workspace and merges export id -> output directory; ids must be unique. */
const collectExportDirectories = (workspaces, build) => {
  const byId = new Map();
  const owner = new Map();
  for (const rel of workspaces) {
    for (const exp of build(rel).exports) {
      if (byId.has(exp.id)) {
        throw new Error(`Export ${exp.id} is declared by both ${owner.get(exp.id)} and ${rel}`);
      }
      byId.set(exp.id, exp.directory);
      owner.set(exp.id, rel);
    }
  }
  return byId;
};

module.exports = { listShowcaseWorkspaces, collectExportDirectories };

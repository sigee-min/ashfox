'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { compareText } = require('../../packages/internal-contracts');

const ASHFOX_GENERATED_DIRS = Object.freeze([
  'dist',
  'build',
  'exports',
  'node_modules',
  '.ashfox',
  '.ashfox-cache',
  '.ashfox-cache-domains',
]);

const readJson = (filePath) => JSON.parse(fs.readFileSync(filePath, 'utf8'));

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

const matchesFileFilter = (name, extSet, exactSet) => {
  if (!extSet && !exactSet) return true;
  if (exactSet && exactSet.has(name)) return true;
  if (!extSet) return false;
  for (const ext of extSet) {
    if (name.endsWith(ext)) return true;
  }
  return false;
};

/** Walks `rootDir` deterministically skipping generated build/cache directories. */
const collectDirectoryFiles = (
  rootDir,
  { extensions, exactNames, ignoredDirs = ASHFOX_GENERATED_DIRS } = {},
) => {
  const ignored = new Set(ignoredDirs);
  const extSet = extensions ? new Set(extensions) : null;
  const exactSet = exactNames ? new Set(exactNames) : null;
  const entries = [];
  const visit = (dir, prefix = '') => {
    const dirents = fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => compareText(a.name, b.name));
    for (const dirent of dirents) {
      if (ignored.has(dirent.name)) continue;
      const relative = prefix + dirent.name;
      const fullPath = path.join(dir, dirent.name);
      if (dirent.isDirectory()) visit(fullPath, `${relative}/`);
      else if (dirent.isFile() && matchesFileFilter(dirent.name, extSet, exactSet)) {
        entries.push({ relative, fullPath });
      }
    }
  };
  visit(rootDir);
  return entries;
};

/** Collects deterministic TypeScript source paths across one or more root directories. */
const collectTypeScriptFiles = (
  roots,
  { includeDeclarations = true, ignoredDirs = ['dist', 'node_modules'] } = {},
) => {
  const list = Array.isArray(roots) ? roots : [roots];
  const files = [];
  for (const rootDir of list) {
    if (!fs.existsSync(rootDir)) continue;
    for (const entry of collectDirectoryFiles(rootDir, {
      extensions: ['.ts', '.tsx'],
      ignoredDirs,
    })) {
      if (!includeDeclarations && entry.fullPath.endsWith('.d.ts')) continue;
      files.push(entry.fullPath);
    }
  }
  return files;
};

module.exports = Object.freeze({
  ASHFOX_GENERATED_DIRS,
  collectDirectoryFiles,
  collectTypeScriptFiles,
  compareText,
  readJson,
  sha256,
});

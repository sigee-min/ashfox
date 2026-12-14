'use strict';
const assert = require('node:assert/strict');
const repoRoot = require('node:path').resolve(__dirname, '../../..');
const tracked = require('node:child_process')
  .execFileSync('git', ['ls-files', '-z'], { cwd: repoRoot, encoding: 'utf8' })
  .split('\0')
  .filter(Boolean);
assert.deepEqual([...new Set(tracked.map((file) => file.split('/')[0]))].sort(), [
  '.git-blame-ignore-revs',
  '.gitattributes',
  '.github',
  '.gitignore',
  'AGENTS.md',
  'LICENSE',
  'README.md',
  'apps',
  'docs',
  'package-lock.json',
  'package.json',
  'packages',
  'scripts',
  'tsconfig.json',
]);
const owners = [
  'apps/site/assets',
  'docs/showcase',
  'docs/skills',
  'packages/library',
  'scripts/config',
];
for (const owner of owners) {
  const files = tracked.filter((file) => file.startsWith(owner + '/'));
  assert.ok(files.length, owner);
  assert.equal(new Set(files.map((file) => file.toLowerCase())).size, files.length, owner);
}

// Compare the migration against the actual PR base, including dotfiles.
// After the cutover the base has no source trees and the inventory above remains.
const fs = require('node:fs');
const path = require('node:path');
const base = process.env.ASHFOX_COMMIT_BASE;
const index = new Set(tracked);

const migrated = new Map(owners.map((owner) => [path.basename(owner), owner]));
if (/^[a-f0-9]{40}$/.test(base) && !/^0+$/.test(base)) {
  const result = require('node:child_process').spawnSync(
    'git',
    ['ls-tree', '-rz', '--name-only', base, '--', ...migrated.keys()],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  if (result.status === 0)
    for (const old of result.stdout.split('\0').filter(Boolean)) {
      const [tree, ...parts] = old.split('/');
      if (tree === 'config' && parts.join('/') === 'tsconfig.tests.json') continue;
      const target = [migrated.get(tree), ...parts].join('/');
      assert.ok(index.has(target), target);
      assert.ok(!fs.lstatSync(path.join(repoRoot, target)).isSymbolicLink(), target);
    }
}
// Resolve imports against the case-sensitive Git index even on macOS.
const relative = /(?:from\s+|(?:import|require)\(\s*)['"](\.\.?\/[^'"]+)['"]/g;
for (const file of tracked.filter((name) => /\.[cm]?[jt]sx?$/.test(name))) {
  const source = fs.readFileSync(path.join(repoRoot, file), 'utf8');
  for (const [, value] of source.matchAll(relative)) {
    const target = path.posix.join(path.posix.dirname(file), value);
    if (
      !owners.some((owner) => target.startsWith(owner + '/')) &&
      !migrated.has(target.split('/')[0])
    )
      continue;
    const suffixes = ['', '.ts', '.js', '.mjs', '/index.ts', '/index.js'];
    assert.ok(
      suffixes.some((ext) => index.has(target + ext)),
      file + ' -> ' + value,
    );
  }
}

// Check the same relative names the CLI, docs archives and installer ship.
const { loadSdkLibraryBundle, SDK_TEXT_EXTENSIONS } = require('../../shared/sdkLibrary');
const { collectDirectoryFiles } = require('../../shared');
const { releaseFiles } = require('../../skill/build');
const { starterFiles } = require('../../release/starter');
const namesUnder = (root) =>
  tracked
    .filter((file) => file.startsWith(root + '/'))
    .map((file) => file.slice(root.length + 1))
    .sort();
const sdk = namesUnder('packages/library/sdk').filter((file) =>
  ['.ts', ...SDK_TEXT_EXTENSIONS].includes(path.extname(file)),
);
assert.deepEqual(Object.keys(loadSdkLibraryBundle(repoRoot)).sort(), sdk);
assert.deepEqual(namesUnder('docs/skills/ashfox'), [...releaseFiles].sort());
const workspace = 'docs/showcase';
const archive = collectDirectoryFiles(path.join(repoRoot, workspace)).map((file) => file.relative);
assert.deepEqual(archive.sort(), namesUnder(workspace));
for (const [name, text] of Object.entries(starterFiles(repoRoot))) {
  const file = workspace + '/' + name;
  assert.ok(index.has(file), file);
  assert.equal(text, fs.readFileSync(path.join(repoRoot, file), 'utf8'));
}

const directories = new Set();
for (const file of tracked) {
  let dir = path.posix.dirname(file);
  while (dir !== '.' && !directories.has(dir)) {
    directories.add(dir);
    dir = path.posix.dirname(dir);
  }
}
for (const file of tracked.filter((name) => name.endsWith('.md'))) {
  const source = fs.readFileSync(path.join(repoRoot, file), 'utf8');
  for (const [, link] of source.matchAll(/\]\(([^)\s#?]+)/g)) {
    if (/^(?:[a-z]+:|\/)/i.test(link)) continue;
    const target = path.posix.join(path.posix.dirname(file), link).replace(/\/$/, '');
    if (
      !owners.some((owner) => target === owner || target.startsWith(owner + '/')) &&
      !migrated.has(target.split('/')[0])
    )
      continue;
    assert.ok(index.has(target) || directories.has(target), file + ' -> ' + link);
  }
}
for (const cwd of ['', ...require('../../../package.json').workspaces]) {
  const { scripts } = JSON.parse(fs.readFileSync(path.join(repoRoot, cwd, 'package.json'), 'utf8'));
  for (const command of Object.values(scripts ?? {})) {
    for (const [, entry] of command.matchAll(/\bnode\s+([\w./-]+\.[cm]?js)\b/g)) {
      assert.ok(index.has(path.posix.join(cwd, entry)), cwd + ' -> ' + entry);
    }
  }
}

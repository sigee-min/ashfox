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

const fs = require('node:fs');
const path = require('node:path');
const index = new Set(tracked);

// Resolve imports against the case-sensitive Git index even on macOS.
const relative = /(?:from\s+|(?:import|require)\(\s*)['"](\.\.?\/[^'"]+)['"]/g;
for (const file of tracked.filter((name) => /\.[cm]?[jt]sx?$/.test(name))) {
  const source = fs.readFileSync(path.join(repoRoot, file), 'utf8');
  for (const [, value] of source.matchAll(relative)) {
    const target = path.posix.join(path.posix.dirname(file), value);
    if (!owners.some((owner) => target.startsWith(owner + '/'))) continue;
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
const sdk = namesUnder('packages/library/sdk').filter(
  (file) =>
    !file.startsWith('unity/') &&
    !file.startsWith('godot/') &&
    !file.startsWith('bevy/') &&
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
    if (!owners.some((owner) => target === owner || target.startsWith(owner + '/'))) continue;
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

'use strict';
const assert = require('node:assert/strict');
const { repoRoot } = require('./harness');
const tracked = require('node:child_process')
  .execFileSync('git', ['ls-files', '-z'], { cwd: repoRoot, encoding: 'utf8' })
  .split('\0')
  .filter(Boolean);
assert.deepEqual([...new Set(tracked.map((file) => file.split('/')[0]))].sort(), [
  '.agents',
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

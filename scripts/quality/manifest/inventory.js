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
for (const owner of [
  'apps/site/assets',
  'docs/showcase',
  'docs/skills',
  'packages/library',
  'scripts/config',
]) {
  const files = tracked.filter((file) => file.startsWith(owner + '/'));
  assert.ok(files.length, owner);
  assert.equal(new Set(files.map((file) => file.toLowerCase())).size, files.length, owner);
}

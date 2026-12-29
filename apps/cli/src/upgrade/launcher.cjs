#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const { join, basename } = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');

function windowsTool(name, args) {
  return execFileSync(join(process.env.SystemRoot, 'System32', name + '.exe'), args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000,
  }).trim();
}
function protect(root) {
  const user = windowsTool('whoami', ['/user', '/fo', 'csv', '/nh']).match(/S-1-\d+(?:-\d+)+/u);
  if (!user) throw Error('Cannot identify Windows user');
  windowsTool('icacls', [root, '/inheritance:r', '/grant:r', '*' + user[0] + ':(OI)(CI)F', '/L']);
}
function privateWindows(file, directory) {
  const entries = windowsTool('icacls', [file, '/L'])
    .slice(file.length)
    .split(/\r?\n\s*\r?\n/)[0]
    .trim();
  const acl = directory ? '(OI)(CI)(F)' : '(F)';
  const user = windowsTool('whoami', []);
  if (
    ![user + ':' + acl, user + ':(I)' + acl].some(
      (rule) => entries.toLowerCase() === rule.toLowerCase(),
    )
  )
    throw Error('Unsafe Windows permissions');
}
function check(file, directory = false) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (
    (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n) ||
    fs.realpathSync.native(file) !== file
  )
    throw Error('Unsafe direct installation path');
  if (process.platform === 'win32') privateWindows(file, directory);
  else if (
    stat.uid !== BigInt(process.getuid()) ||
    (stat.mode & 0o7777n) !==
      (directory ? 0o700n : basename(file) === 'ashfox.cjs' ? 0o500n : 0o600n)
  )
    throw Error('Unsafe direct installation permissions');
  return stat.dev + '-' + stat.ino;
}
function identity(file) {
  const id = check(file);
  return id + '-' + createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}
function active(root) {
  check(root, true);
  const pointer = join(root, 'active');
  check(pointer);
  const text = fs.readFileSync(pointer, 'utf8');
  const { generation, version, launcher, binary } = JSON.parse(text);
  if (
    typeof generation !== 'string' ||
    !/^gen-[0-9a-f]{32}$/.test(generation) ||
    launcher !== identity(join(root, 'ashfox.cjs'))
  )
    throw Error('Invalid direct install metadata');
  const dir = join(root, generation);
  check(dir, true);
  const file = join(dir, 'ashfox.cjs');
  if (
    binary !== identity(file) ||
    text !== JSON.stringify({ generation, version, launcher, binary })
  )
    throw Error('Altered Ashfox generation');
  return { file, version, text };
}
if (require.main === module) {
  const { file } = active(__dirname);
  process.argv[1] = file;
  require('node:module').runMain(file);
}
module.exports = { active, check, identity, protect, windowsTool };

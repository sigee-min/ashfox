import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { checkStdlibEntry } from './check/catalog.mjs';

const entries = JSON.parse(
  await readFile(new URL('../dist/media/catalog/stdlib-catalog.json', import.meta.url), 'utf8'),
);
const bySpecifier = new Map(entries.map((entry) => [entry.specifier, entry]));

for (const [specifier, domain, category, module] of [
  ['std/core/index', 'core', 'index', 'index'],
  ['std/asset/notice_board', 'asset', 'notice_board', 'notice_board'],
  ['std/world/leaf/canopy', 'world', 'leaf', 'canopy'],
  ['std/model/motion/humanoid/bow', 'model', 'motion', 'humanoid/bow'],
]) {
  const entry = bySpecifier.get(specifier);
  assert.ok(entry, specifier);
  assert.deepEqual([entry.domain, entry.category, entry.module], [domain, category, module]);
}

const board = bySpecifier.get('std/asset/notice_board');
const failures = [];
checkStdlibEntry(
  { ...board, domain: 'unknown', module: '', imports: ['std/missing/module'], usedBy: ['missing'] },
  new Set(bySpecifier.keys()),
  new Set(),
  failures,
);
assert.deepEqual(failures, [
  'Invalid stdlib domain unknown for std/asset/notice_board',
  'Incomplete stdlib entry: std/asset/notice_board',
  'Broken stdlib import std/missing/module in std/asset/notice_board',
  'Broken stdlib usedBy id missing in std/asset/notice_board',
]);

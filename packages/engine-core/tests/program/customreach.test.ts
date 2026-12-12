import assert from 'node:assert/strict';
import { collectStructureOnlyCustomPaths } from '../../src/compiler/directory/structureCustom';
import type { DirectoryFile, DirectoryWorkspace } from '../../src/project/directory/contract';
import type { AssetSourceParseResult } from '../../src/project/program/asset/contract';

const config: DirectoryWorkspace = {
  format: 'ashfox-workspace',
  version: 2,
  name: 'custom',
  packages: [],
  include: [],
  ignore: [],
  build: { directory: 'build' },
  exports: [],
};

const files = new Map<string, DirectoryFile>();
const units = new Map<string, AssetSourceParseResult>();
const entries = ['part0.ashfox'];
const count = 256;
for (let i = 0; i < count; i++) {
  const path = `part${i}.ashfox`;
  const next = (i + 1) % count;
  files.set(path, {
    path,
    source: `ashfox 1\nmodel part${i} { import "./part${next}.ashfox" as child; }`,
  });
}

const excluded = (paths: string[]) =>
  collectStructureOnlyCustomPaths(config, entries, new Set(paths), files, units);

// Each cold parse writes its result to the unit cache.
assert.equal(excluded([]).size, 0);
assert.equal(units.size, 0);
const unreadable = new Map<string, DirectoryFile>();
unreadable.get = () => assert.fail('Unexpected uncached graph visit');
assert.equal(collectStructureOnlyCustomPaths(config, entries, new Set(), unreadable).size, 0);

const isolated = 'isolated.ashfox';
files.set(isolated, { path: isolated, source: 'ashfox 1\nmodel isolated {}' });
assert.deepEqual(excluded(['part255.ashfox', isolated]), new Set([isolated]));
assert.equal(units.size, count);
assert.equal(units.has(isolated), false);

units.clear();
files.set('part1.ashfox', { path: 'part1.ashfox', source: 'invalid' });
assert.deepEqual(excluded(['part2.ashfox']), new Set(['part2.ashfox']));
assert.equal(units.size, 2);
assert.ok(units.get('part1.ashfox')?.diagnostics.length);

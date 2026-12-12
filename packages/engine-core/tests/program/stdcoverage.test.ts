import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mergeVirtualLibraryFiles, virtualLibraryLogicalPath } from '../../src';
import { scanStdLibrary } from './stdexport/scan';

const modules = scanStdLibrary();
const library = new Map([...modules].map(([spec, mod]) => [spec, mod.source]));
const sources = fs
  .readdirSync(path.resolve(__dirname, '../../../../packages/library/std'), {
    recursive: true,
    encoding: 'utf8',
  })
  .filter((file) => file.endsWith('.ashfox'));
assert.ok(modules.has('std/sprite/tile/flora'));
assert.equal(modules.size, sources.length);

// Probe each module independently. A direct import of every module at once would
// hide missing transitive dependencies and accidental eager loading.
for (const spec of modules.keys()) {
  const expected = new Set([spec]);
  for (const current of expected) {
    const mod = modules.get(current);
    assert.ok(mod, `Unresolved import ${current} from ${spec}`);
    for (const dependency of mod.imports.values()) expected.add(dependency);
  }
  const input = {
    path: 'assets/probe.ashfox',
    source: `ashfox 1 module probe { import "${spec}" as subject; }`,
  };
  const resolved = mergeVirtualLibraryFiles([input], library, (path, source) => ({ path, source }));
  assert.deepEqual(
    resolved.map((file) => file.path).sort(),
    [input.path, ...[...expected].map(virtualLibraryLogicalPath)].sort(),
    spec,
  );
  for (const current of expected) {
    assert.equal(
      resolved.find((file) => file.path === virtualLibraryLogicalPath(current))?.source,
      library.get(current),
    );
  }
}
console.log(`Verified import closures for ${modules.size} standard modules`);

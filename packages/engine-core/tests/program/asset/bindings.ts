import assert from 'node:assert/strict';
import { elaborateAssetDesigns } from '../../../src/compiler/program/asset/design';
import { resolveWorkspaceEntryCompilation } from '../../../src/project/workspace/graph';
import { workspaceFixture } from '../../project/workspace/fixtures';

for (const count of [32, 64]) {
  const names = Array.from({ length: count }, (_, i) => 'D' + i);
  const declarations = names
    .map((name) => 'export design ' + name + ' { size: unit = 1u; }')
    .join(' ');
  const reversed = names.slice().reverse().join(',');
  const main =
    'ashfox 1 model main { import "./lib.ashfox" { ' +
    reversed +
    ',Missing }; design D0 { size: unit = 2u; } }';
  const workspace = workspaceFixture(
    [
      { path: 'dragon/main.ashfox', source: main },
      { path: 'dragon/lib.ashfox', source: 'ashfox 1 module lib { ' + declarations + ' }' },
    ],
    { modules: [{ subpath: './lib', path: 'lib.ashfox' }] },
  );
  const resolved = resolveWorkspaceEntryCompilation(workspace, {
    packageName: 'dragon',
    entryName: 'main',
  });
  assert.ok(resolved.ok, resolved.ok ? '' : JSON.stringify(resolved.diagnostics));
  const { closure } = resolved.value;
  let reads = 0;
  let builds = 0;
  const files = closure.files.map((file) => {
    if (file.identity.path !== 'dragon/lib.ashfox') return file;
    const exports = new Proxy(file.exportedNames, {
      get(target, key) {
        if (key === Symbol.iterator) builds++;
        if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
        return Reflect.get(target, key);
      },
    });
    return { ...file, exportedNames: exports };
  });
  const issues: unknown[] = [];
  elaborateAssetDesigns({ ...closure, files }, (path, span, code) =>
    issues.push([path, span, code]),
  );
  assert.equal(builds, 1);
  assert.equal(reads, count);
  assert.deepEqual(issues.shift(), [
    'dragon/main.ashfox',
    closure.root.unit.declarations.find((d) => d.id === 'D0')!.span,
    'asset.design-namespace',
  ]);
  assert.deepEqual(
    issues,
    ['asset.duplicate-symbol', 'asset.unresolved-symbol'].map((code, i) => [
      'dragon/main.ashfox',
      closure.root.unit.imports[count - 1 + i]!.span,
      code,
    ]),
  );
}

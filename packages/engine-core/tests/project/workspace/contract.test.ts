import assert from 'node:assert/strict';

import { normalizeLogicalPath } from '../../../src/project/workspace/path';
import { prepareCompilationSnapshot } from '../../../src/project/workspace/graph';
import { withWorkspaceLimits } from '../../../src/project/workspace/limits';
import { assetSource, workspaceFixture } from './fixtures';

const source = assetSource('main');
const workspace = workspaceFixture([{ path: 'dragon/main.ashfox', source }]);
const opened = prepareCompilationSnapshot(workspace);
assert.equal(opened.ok, true, opened.ok ? '' : opened.diagnostics[0]?.message);
if (!opened.ok) throw new Error('fixture should be a valid workspace');
assert.equal(Object.isFrozen(opened.value), true);
assert.equal(Object.isFrozen(opened.value.workspace.files), true);

assert.equal(
  prepareCompilationSnapshot({ ...workspace, manifest: { ...workspace.manifest, extra: true } }).ok,
  false,
);
assert.equal(prepareCompilationSnapshot({ ...workspace, lock: {} }).ok, false);
const changedFile = prepareCompilationSnapshot({
  ...workspace,
  files: [{ path: 'dragon/main.ashfox', source: source + '\n' }],
});
const changedManifest = prepareCompilationSnapshot({
  ...workspace,
  manifest: {
    ...workspace.manifest,
    packages: workspace.manifest.packages.map((pkg) => ({ ...pkg, name: 'other' })),
  },
});
for (const changed of [changedFile, changedManifest]) {
  assert.ok(changed.ok);
  assert.notEqual(changed.value.workspaceHash, opened.value.workspaceHash);
}
const missing = prepareCompilationSnapshot({
  ...workspace,
  manifest: {
    ...workspace.manifest,
    packages: workspace.manifest.packages.map((pkg) => ({
      ...pkg,
      manifest: { ...pkg.manifest, dependencies: [{ name: 'missing' }] },
    })),
  },
});
assert.ok(!missing.ok);
assert.equal(missing.diagnostics[0]?.code, 'workspace.package.dependency_missing');
assert.equal(missing.diagnostics[0]?.source?.packageName, 'dragon');
for (const limits of [
  { maxSourceBytes: source.length - 1 },
  { maxSourceCodeUnits: source.length - 1 },
  { maxPathCodeUnits: 5 },
]) {
  assert.equal(prepareCompilationSnapshot(workspace, { limits }).ok, false);
}

for (const badPath of [
  '../escape.ashfox',
  '/absolute.ashfox',
  'a//b.ashfox',
  'a/./b.ashfox',
  'a/../b.ashfox',
  'a\\b.ashfox',
  'a%2Fb.ashfox',
])
  assert.throws(() => normalizeLogicalPath(badPath));
assert.throws(() => normalizeLogicalPath('e\u0301.ashfox'));
assert.throws(() => normalizeLogicalPath('bad\uD800.ashfox'));
const malformedSource = prepareCompilationSnapshot({
  ...workspace,
  files: [{ path: 'dragon/main.ashfox', source: 'bad\uD800' }],
});
assert.equal(malformedSource.ok, false);

const duplicate = prepareCompilationSnapshot({
  ...workspace,
  files: [
    { path: 'dragon/main.ashfox', source },
    { path: 'dragon/MAIN.ashfox', source },
  ],
});
assert.equal(duplicate.ok, false);

assert.equal(new TextDecoder().decode(new TextEncoder().encode('용')), '용');
assert.throws(() => withWorkspaceLimits({ maxFiles: Number.NaN }));
assert.throws(() => withWorkspaceLimits({ maxFiles: Number.POSITIVE_INFINITY }));
assert.throws(() => withWorkspaceLimits({ maxFiles: 0 }));

console.log('workspace contract readers and authority hash ok');

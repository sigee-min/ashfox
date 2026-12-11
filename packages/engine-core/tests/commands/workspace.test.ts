import assert from 'node:assert/strict';
import { mock } from 'node:test';

import {
  compileAssetWorkspaceEntry,
  compiledModelToProjectDocument,
  openAssetProject,
} from '../../src';
import * as engineCore from '../../src';
import { boneTransformMatchesCanonicalFrame } from '../../src/model/scene';
import { VALID_ASSET_SOURCE, validAssetWorkspace } from '../program/asset/fixture';
import { workspaceFixture } from '../project/workspace/fixtures';

const entry = Object.freeze({ packageName: 'wolf', entryName: 'wolf' });
const identity = {
  id: 'project:command',
  revision: 'revision:1',
  createdAt: '2026-01-01T08:09:10.123Z',
};
const workspace = validAssetWorkspace();
const compiled = compileAssetWorkspaceEntry(workspace, entry);
assert.ok(compiled.ok, compiled.ok ? '' : compiled.diagnostics[0]?.message);

const explicitUpdate = { ...identity, updatedAt: '2026-01-02T12:34:56.789Z' };
for (const seed of [identity, explicitUpdate]) {
  const opened = openAssetProject({ workspace, entry, identity: seed });
  assert.ok(opened.ok, opened.ok ? '' : opened.diagnostics[0]?.message);
  const { project } = opened;
  const { document } = project;
  const updatedAt = 'updatedAt' in seed ? seed.updatedAt : seed.createdAt;
  assert.deepEqual(project.entry, entry);
  assert.deepEqual(project.build, compiled.build);
  assert.equal(project.id, seed.id);
  assert.equal(project.revision, seed.revision);
  assert.equal(project.createdAt, seed.createdAt);
  assert.equal(project.updatedAt, updatedAt);
  assert.equal(document.id, seed.id);
  assert.equal(document.revision, seed.revision);
  assert.equal(document.createdAt, seed.createdAt);
  assert.equal(document.updatedAt, updatedAt);
  assert.deepEqual(
    document,
    compiledModelToProjectDocument(compiled.model, { ...seed, sealBones: false }),
  );

  assert.ok(Object.isFrozen(opened));
  assert.ok(Object.isFrozen(project));
  assert.ok(Object.isFrozen(document));
  assert.ok(Object.isFrozen(document.settings.textureResolution));
  assert.ok(Object.isFrozen(document.scene.nodes));
  assert.ok(Object.isFrozen(document.textures));
  assert.ok(Object.isFrozen(document.animations));
  const bone = Object.values(document.scene.nodes).find((node) => node.kind === 'bone');
  assert.ok(bone && bone.kind === 'bone' && boneTransformMatchesCanonicalFrame(bone));
  assert.ok(Object.isFrozen(bone.canonicalFrame?.origin));
}

const invalidWorkspace = {
  ...validAssetWorkspace(),
  files: validAssetWorkspace().files.map((file) =>
    file.path === 'wolf/main.ashfox' ? { ...file, source: 'ashfox 1\nmodel wolf {' } : { ...file },
  ),
};
const invalid = openAssetProject({
  workspace: {
    ...invalidWorkspace,
    lock: undefined as never,
  },
  entry,
  identity,
});
assert.equal(invalid.ok, false);

// A non-canonical, multi-entry workspace must be read once and retain precisely
// the validated authority used to resolve and compile its selected entry.
const multipleEntries = workspaceFixture(
  [
    { path: 'wolf/other.ashfox', source: VALID_ASSET_SOURCE.replace('model wolf', 'model other') },
    { path: 'wolf/main.ashfox', source: VALID_ASSET_SOURCE },
  ],
  {
    root: 'wolf',
    packageName: 'wolf',
    entries: [
      { name: 'other', path: 'other.ashfox' },
      { name: 'wolf', path: 'main.ashfox' },
    ],
  },
);
const expectedMultiple = compileAssetWorkspaceEntry(multipleEntries, entry);
assert.ok(expectedMultiple.ok);
const workspaceReader: typeof import('../../src/project/workspace/reader') = require('../../src/project/workspace/reader');
const readSpy = mock.fn(workspaceReader.readAuthoredAssetWorkspace);
const readerGetter = mock.getter(workspaceReader, 'readAuthoredAssetWorkspace', () => readSpy);
try {
  const opened = openAssetProject({ workspace: multipleEntries, entry, identity });
  assert.ok(opened.ok);
  assert.equal(readSpy.mock.callCount(), 1, 'opening must validate the complete workspace once');
  const validated = readSpy.mock.calls[0]?.result;
  assert.ok(validated?.ok);
  assert.equal(opened.project.workspace, validated.value);
  assert.notEqual(opened.project.workspace, multipleEntries);
  assert.deepEqual(
    opened.project.workspace.files.map((file) => file.path),
    ['wolf/main.ashfox', 'wolf/other.ashfox'],
  );
  assert.deepEqual(opened.project.build, expectedMultiple.build);
  assert.deepEqual(
    opened.project.document,
    compiledModelToProjectDocument(expectedMultiple.model, {
      ...identity,
      sealBones: false,
    }),
  );

  // Changing an unselected source without resealing the lock still fails the
  // full workspace read, even when the selected entry itself is valid.
  const staleWorkspace = {
    ...multipleEntries,
    files: multipleEntries.files.map((file) =>
      file.path === 'wolf/other.ashfox' ? { ...file, source: file.source + '\n' } : file,
    ),
  };
  const unexpectedLock = { ...multipleEntries.lock, extra: true };
  const invalidContract = { ...multipleEntries, lock: unexpectedLock };
  const badSource = validAssetWorkspace('ashfox 1\nmodel wolf {');
  const missingEntry = { packageName: 'wolf', entryName: 'missing' };
  for (const [candidate, selector] of [
    [staleWorkspace, entry],
    [invalidContract, entry],
    [badSource, entry],
    [multipleEntries, missingEntry],
  ] as const) {
    readSpy.mock.resetCalls();
    const failure = openAssetProject({ workspace: candidate, entry: selector, identity });
    assert.equal(readSpy.mock.callCount(), 1);
    assert.ok(!failure.ok);
    assert.ok(Object.isFrozen(failure.diagnostics));
    const read = readSpy.mock.calls[0]?.result;
    assert.ok(read);
    if (!read.ok) assert.deepEqual(failure.diagnostics, read.diagnostics);

    readSpy.mock.resetCalls();
    const publicResult = compileAssetWorkspaceEntry(candidate, selector);
    assert.equal(readSpy.mock.callCount(), 1, 'public compilation still validates raw workspaces');
    assert.deepEqual(failure, publicResult);
    if (candidate === badSource) {
      assert.ok(read.ok, 'source parsing is reached after the strict workspace read');
      assert.equal(failure.diagnostics[0]?.source?.packageName, 'wolf');
      assert.equal(failure.diagnostics[0]?.source?.path, 'wolf/main.ashfox');
    }
    if (candidate === staleWorkspace)
      assert.ok(!read.ok, 'stale unselected bytes fail strict read');
    if (candidate === invalidContract) assert.ok(!read.ok, 'unknown lock keys fail strict read');
    if (selector === missingEntry) {
      assert.ok(read.ok);
      assert.equal(failure.diagnostics[0]?.code, 'workspace.entry.missing');
    }
  }

  readSpy.mock.resetCalls();
  const publicCompiled = compileAssetWorkspaceEntry(multipleEntries, entry);
  assert.equal(readSpy.mock.callCount(), 1);
  assert.deepEqual(publicCompiled, expectedMultiple);
  assert.deepEqual(Object.keys(publicCompiled).sort(), ['build', 'model', 'ok']);
  assert.equal('compileAssetWorkspaceEntryFromSnapshot' in engineCore, false);

  // Invalid command identity precedes even the strict workspace read.
  readSpy.mock.resetCalls();
  const badIdentity = openAssetProject({
    workspace: multipleEntries,
    entry,
    identity: { ...identity, id: '' },
  });
  assert.equal(readSpy.mock.callCount(), 0);
  assert.ok(!badIdentity.ok);
  assert.equal(badIdentity.diagnostics[0]?.code, 'asset-project.invalid-identity');

  // Unexpected read exceptions still fail closed at the command boundary.
  readSpy.mock.mockImplementationOnce(() => {
    throw new Error('read failure');
  });
  const readFailure = openAssetProject({ workspace: multipleEntries, entry, identity });
  assert.equal(readSpy.mock.callCount(), 1);
  assert.ok(!readFailure.ok);
  assert.equal(readFailure.diagnostics[0]?.code, 'asset-project.failure');
} finally {
  readerGetter.mock.restore();
}

console.log('workspace project boundary ok');

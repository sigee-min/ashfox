import assert from 'node:assert/strict';

import {
  compileAssetWorkspaceEntry,
  compiledModelToProjectDocument,
  openAssetProject,
} from '../../src';
import { boneTransformMatchesCanonicalFrame } from '../../src/model/scene';
import { validAssetWorkspace } from '../program/asset/fixture';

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

console.log('workspace project boundary ok');

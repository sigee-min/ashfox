import assert from 'node:assert/strict';
import { lowerIndexedAssetGeometry } from '../../../src/compiler/program/asset/canonicalGeometry';
import { lowerAssetRigAndMotions } from '../../../src/compiler/program/asset/canonicalRig';
import { instantiateAsset } from '../../../src/compiler/program/asset/instantiate';
import type { InstantiatedBone } from '../../../src/compiler/program/asset/ir';
import { compileWorkspace, root } from './parserfixture';

const compiled = compileWorkspace(root);
assert.ok(compiled.ok);
const result = instantiateAsset(compiled.hir);
assert.ok(result.ok);
const { ir } = result;
const chest = ir.bones.find((bone) => bone.id === 'chest')!;
const body = ir.instances.find((instance) => instance.id === 'body')!;
const cube = body.geometry.find((node) => node.kind === 'cube')!;

const chain = (depth: number): InstantiatedBone[] =>
  Array.from({ length: depth }, (_, i) => ({
    ...chest,
    id: `bone${i + 1}`,
    semanticJoint: `joint${i + 1}`,
    parentId: i === 0 ? null : `joint${i}`,
  }));

const pivots = (depth: number) => {
  const bones = chain(depth);
  const rig = lowerAssetRigAndMotions({
    ...ir,
    bones,
    instances: [],
    connections: [],
    motions: [],
  });
  assert.ok(rig.ok);
  const byId = new Map(rig.bones.map((b) => [b.id, b]));
  return [64, depth].map((index) => {
    const node = byId.get(`bone${index}`);
    assert.ok(node);
    return node.transform.pivot;
  });
};

for (const depth of [128, 129, 4096]) {
  assert.deepEqual(pivots(depth), [
    [0, 1280, 0],
    [0, depth * 20, 0],
  ]);
}

for (const parentId of ['joint1', 'joint129', 'missing']) {
  const bones = chain(129);
  bones[0] = { ...bones[0]!, parentId };
  const rig = lowerAssetRigAndMotions({
    ...ir,
    bones,
    instances: [],
    connections: [],
    motions: [],
  });
  assert.equal(rig.ok, false);
}

for (const [identity, code] of [
  [{ id: 'bone1' }, 'asset.duplicate-bone-id'],
  [{ id: 'a', semanticJoint: 'joint1' }, 'asset.duplicate-semantic-joint'],
  [{ id: '' }, 'asset.invalid-bone-id'],
  [{ semanticJoint: '' }, 'asset.invalid-bone-id'],
] as const) {
  const [first, second] = chain(2);
  const duplicate = {
    ...second!,
    ...identity,
    parentId: null,
    sourcePath: 'second.ashfox',
  };
  const input = {
    ...ir,
    bones: [first!, duplicate],
    instances: [],
    connections: [],
    motions: [],
  };
  const rig = lowerAssetRigAndMotions(input);
  assert.ok(!rig.ok);
  assert.deepEqual(
    rig.diagnostics.map(({ path, span, code }) => ({ path, span, code })),
    [{ path: duplicate.sourcePath, span: duplicate.span, code }],
  );
}

{
  const attachments = ['bone1', 'joint2'].map((attachmentBoneId) => ({
    ...cube,
    kind: 'bone' as const,
    id: 'mount/' + attachmentBoneId,
    attachmentBoneId,
    properties: [],
    children: [],
    surface: null,
  }));
  const input = {
    ...ir,
    bones: chain(2),
    instances: [{ ...body, geometry: attachments }],
    connections: [],
    motions: [],
  };
  const rig = lowerAssetRigAndMotions(input);
  assert.ok(rig.ok);
  assert.equal(rig.boneIndex.semanticToId.get('joint2'), 'bone2');
  assert.equal(rig.boneIndex.byId.get('bone1'), input.bones[0]);
  const indexedInput = {
    ...input,
    get bones(): readonly InstantiatedBone[] {
      return assert.fail('Geometry must reuse the rig index');
    },
  };
  const geometry = lowerIndexedAssetGeometry(
    indexedInput,
    [],
    rig.boneIndex,
    (_path, _span, code) => assert.fail(code),
  );
  assert.deepEqual(
    geometry?.nodes.map((node) => node.parentId),
    ['bone1', 'bone2'],
  );
}

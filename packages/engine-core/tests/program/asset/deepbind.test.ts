import assert from 'node:assert/strict';
import { compareText } from '@ashfox/internal-contracts';
import {
  createBoneLayouts,
  createGeometryLayout,
} from '../../../src/compiler/program/asset/canonicalLayout';
import { indexBones } from '../../../src/compiler/program/asset/canonicalBones';
import {
  lowerAssetGeometry,
  lowerIndexedAssetGeometry,
} from '../../../src/compiler/program/asset/canonicalGeometry';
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
const connection = ir.connections[0]!;

const chain = (depth: number): InstantiatedBone[] =>
  Array.from({ length: depth }, (_, i) => ({
    ...chest,
    id: `bone${i + 1}`,
    semanticJoint: `joint${i + 1}`,
    parentId: i === 0 ? null : `joint${i}`,
  }));

const layoutFor = (bones: readonly InstantiatedBone[]) =>
  createGeometryLayout(indexBones(bones, []), [], new Map(), (record) => record.parentNodeId, {
    failed: false,
    issue: (_path, _span, code) => assert.fail(code),
  });

const pivots = (depth: number, deepName: string) => {
  const bones = chain(depth);
  const layout = layoutFor(bones);
  const rig = createBoneLayouts(
    new Map(bones.map((bone) => [bone.id, bone])),
    new Map(bones.map((bone, i) => [bone.id, bones[i - 1]?.id ?? null])),
  );
  const tip = rig(`bone${depth}`);
  assert.ok(tip);
  const records = [
    {
      node: { ...cube, id: 'middle' },
      instance: body,
      parentNodeId: 'joint64',
    },
    {
      node: { ...cube, id: deepName },
      instance: body,
      parentNodeId: `joint${depth}`,
    },
  ];
  for (const record of records.sort((a, b) => compareText(a.node.id, b.node.id))) {
    assert.ok(layout.shifted(record), record.node.id);
  }
  return [64, depth].map((index) => {
    const frame = layout.connectionFrame({
      ...connection,
      targetBoneId: `bone${index}`,
    });
    assert.ok(frame);
    assert.deepEqual(frame.origin, rig(`bone${index}`)?.origin);
    assert.ok(frame.origin.every((value) => value.denominator === 1n));
    return frame.origin.map((value) => value.numerator);
  });
};

for (const depth of [128, 129, 4096]) {
  const shallowFirst = pivots(depth, 'z');
  assert.deepEqual(shallowFirst, [
    [0n, 1280n, 0n],
    [0n, BigInt(depth * 20), 0n],
  ]);
  assert.deepEqual(pivots(depth, 'a'), shallowFirst);
}

for (const parentId of ['joint1', 'joint129', 'missing']) {
  const bones = chain(129);
  bones[0] = { ...bones[0]!, parentId };
  const layout = layoutFor(bones);
  for (const targetBoneId of ['joint129', 'bone64', 'bone1']) {
    assert.equal(layout.connectionFrame({ ...connection, targetBoneId }), null);
  }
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
    rig.diagnostics.map((d) => d.code),
    [code],
  );
  const issues: object[] = [];
  const product = lowerAssetGeometry(input, [], (path, span, code, message) =>
    issues.push({ path, span, code, message }),
  );
  assert.equal(product, null);
  assert.deepEqual(issues, [
    {
      path: duplicate.sourcePath,
      span: duplicate.span,
      code,
      message: rig.diagnostics[0]!.message,
    },
  ]);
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
  assert.deepEqual(
    geometry,
    lowerAssetGeometry(input, [], (_path, _span, code) => assert.fail(code)),
  );
}

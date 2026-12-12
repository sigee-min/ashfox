import { geometryKinds } from '../../../src/compiler/program/asset/geometryKinds';
import assert from 'node:assert/strict';
import { propertyMap } from '../../../src/compiler/program/asset/geometrySupport';
import type { InstantiatedGeometryNode } from '../../../src/compiler/program/asset/ir';
import { assetBooleanValue } from '../../../src/compiler/program/asset/value/contract';
import { sourceSpan } from '../../../src/project/source/lexer';

const span = sourceSpan('shape', 0, 5);
const validate = (kind: InstantiatedGeometryNode['kind'], names: readonly string[]) => {
  const issues: string[] = [];
  const properties = names.map((name) => ({ name, value: assetBooleanValue(true), span }));
  const node = {
    kind,
    id: 'shape',
    attachmentBoneId: null,
    properties,
    children: [],
    surface: null,
    sourcePath: 'shape.ashfox',
    span,
  };
  propertyMap(node, {
    failed: false,
    issue: (path, location, code) => {
      assert.equal(path, node.sourcePath);
      assert.equal(location, span);
      issues.push(code);
    },
  });
  return issues;
};

for (const kind of Object.keys(geometryKinds) as (keyof typeof geometryKinds)[]) {
  const { fields, required } = geometryKinds[kind];
  const valid = Object.keys(fields);
  assert.deepEqual(validate(kind, valid), [], kind);
  assert.deepEqual(
    validate(kind, []),
    required.map(() => 'asset.missing-geometry-property'),
    kind,
  );
  assert.deepEqual(
    validate(kind, [...valid, 'constructor']),
    ['asset.invalid-geometry-property'],
    kind,
  );
  assert.deepEqual(
    validate(kind, [...valid, valid[0]!]),
    ['asset.duplicate-geometry-property'],
    kind,
  );
}
assert.deepEqual(
  validate('expression_slot', ['size', 'placement', 'axis', 'mirror_x']),
  Array(3).fill('asset.invalid-geometry-property'),
);

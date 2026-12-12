import assert from 'node:assert/strict';

import { validateGeometryHierarchy } from '../../../src/compiler/program/asset/assembly';
import type { TypedGeometryStatement } from '../../../src/compiler/program/asset/contract';

const point = { line: 1, column: 1, offset: 0 };
const block = (
  id: string,
  offset: number,
  statements: readonly TypedGeometryStatement[] = [],
  keyword: 'bone' | 'cube' = 'bone',
) => ({
  kind: 'typed-geometry-block' as const,
  keyword,
  id,
  span: { start: { ...point, offset }, end: { ...point, offset: offset + 1 } },
  statements,
});

const validate = (roots: readonly TypedGeometryStatement[]) => {
  const issues: [number, string][] = [];
  const visits: number[] = [];
  const bones = validateGeometryHierarchy(roots, {
    path: 'model.ashfox',
    boundBones: new Set(['bound']),
    anchorBone: 'anchor',
    issue: (_, span, code) => issues.push([span.start.offset, code]),
    budget: (span) => visits.push(span.start.offset),
  });
  return { issues, visits, bones: [...bones] };
};

{
  let reads = 0;
  const leaf = {
    ...block('leaf', 65, [], 'cube'),
    get id() {
      reads++;
      return 'leaf';
    },
  };
  let child: TypedGeometryStatement = leaf;
  for (let i = 64; i > 0; i--) child = block('private' + i, i, [child]);
  const result = validate([block('bound', 0, [child])]);
  assert.equal(reads, 0, 'Hierarchy traversal must not collect non-bone IDs for an ancestry path');
  assert.deepEqual(result.issues, []);
  assert.equal(result.bones.length, 65);
  assert.deepEqual(
    result.visits,
    Array.from({ length: 66 }, (_, i) => i),
  );
}

assert.deepEqual(
  validate([
    block('anchor', 0, [block('private', 1)]),
    block('invalid', 2, [block('private', 3)]),
    block('bound', 4, [], 'cube'),
    block('bound', 5),
  ]),
  {
    issues: [
      [2, 'asset.unanchored-geometry'],
      [3, 'asset.duplicate-geometry-bone'],
      [4, 'asset.unanchored-geometry'],
    ],
    visits: [0, 1, 2, 3, 4, 5],
    bones: ['anchor', 'private', 'invalid', 'bound'],
  },
);

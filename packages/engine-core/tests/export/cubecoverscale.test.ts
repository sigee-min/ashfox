import assert from 'node:assert/strict';

import { buildBoxTree, searchBoxTree, type AxisBox, type BoxTree } from '../../src/boxTree';
import { compileOpaqueCubeFaceOcclusion } from '../../src/export/occlusion/cube';
import {
  CUBE_FACE_DIRECTIONS,
  type CubeFaceDirection,
  type ProjectDocument,
  type SceneNode,
  type Vec3,
} from '../../src/model';
import { createProjectDocument } from '../../src/project/create';
import { assertBoxPartitions } from '../support/boxpartitions';

const PARENTS = ['left', 'right'] as const;
const TURNED: Vec3 = [0, 90, 0];
const EPSILON = 0.000001;

const transformOf = (rotation: Vec3): SceneNode['transform'] => ({
  position: [0, 0, 0],
  rotation,
  scale: [1, 1, 1],
  pivot: [0, 0, 0],
});

const box = (min: Vec3, size: Vec3): AxisBox => ({
  min,
  max: [min[0] + size[0], min[1] + size[1], min[2] + size[2]],
});

const cube = (id: string, parentId: string, { min, max }: AxisBox, rotation: Vec3): SceneNode => {
  const face = { enabled: true, textureId: 'atlas', uv: [0, 0, 4, 4] as const };
  return {
    id,
    name: id,
    kind: 'cube',
    parentId,
    visible: true,
    geometryMode: 'axis-box',
    bounds: { from: min, to: max },
    inflate: 0,
    mirror: false,
    boxUv: false,
    transform: transformOf(rotation),
    faces: {
      north: face,
      south: face,
      east: face,
      west: face,
      up: face,
      down: face,
    },
  };
};

/** Places the same boxes under two parents, the second one in a rotated frame. */
const documentOf = (boxes: readonly AxisBox[]): ProjectDocument => {
  const base = createProjectDocument({
    id: 'coverscale',
    name: 'coverscale',
    revision: 'r1',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  const nodes: Record<string, SceneNode> = {};
  for (const id of PARENTS) {
    nodes[id] = {
      id,
      name: id,
      kind: 'bone',
      parentId: null,
      visible: true,
      transform: transformOf([0, 0, 0]),
    };
    boxes.forEach((bounds, index) => {
      const cubeId = `${id}-${index}`;
      nodes[cubeId] = cube(cubeId, id, bounds, id === 'right' ? TURNED : [0, 0, 0]);
    });
  }
  return {
    ...base,
    scene: { roots: [...PARENTS], nodes },
    textures: {
      atlas: {
        id: 'atlas',
        name: 'atlas',
        width: 16,
        height: 16,
        source: {
          bucket: 'test',
          key: 'atlas.png',
          contentType: 'image/png',
          contentHash: 'x',
        },
        visible: true,
        sampling: 'nearest',
        colorSpace: 'srgb',
        renderMode: 'default',
        renderSides: 'auto',
        raster: {
          background: '#6c7685',
          backgroundAlpha: 255,
          canvasDetails: [],
        },
      },
    },
  };
};

const measure = (boxes: readonly AxisBox[]) => {
  let visits = 0;
  const occlusion = compileOpaqueCubeFaceOcclusion(documentOf(boxes), {}, () => {
    visits += 1;
  });
  const faces = (parent: string): (readonly CubeFaceDirection[])[] =>
    boxes.map((_, index) => [...(occlusion.get(`${parent}-${index}`) ?? [])]);
  assert.deepEqual(faces('right'), faces('left'), 'Both parents must cull the same faces.');
  return {
    faces: faces('left'),
    visitsPerCube: visits / (boxes.length * PARENTS.length),
  };
};

/** Reference: tests every cell midpoint of a face against every sibling. */
const FACES: Record<CubeFaceDirection, readonly [0 | 1 | 2, 0 | 1 | 2, 0 | 1 | 2, 'min' | 'max']> =
  {
    north: [2, 0, 1, 'min'],
    south: [2, 0, 1, 'max'],
    east: [0, 2, 1, 'max'],
    west: [0, 2, 1, 'min'],
    up: [1, 0, 2, 'max'],
    down: [1, 0, 2, 'min'],
  };

const pairwiseCovered = (
  target: AxisBox,
  boxes: readonly AxisBox[],
  direction: CubeFaceDirection,
): boolean => {
  const [normal, first, second, side] = FACES[direction];
  const plane = target[side][normal];
  const covers = boxes.filter(
    ({ min, max }) =>
      (side === 'max'
        ? min[normal] <= plane + EPSILON && max[normal] > plane + EPSILON
        : max[normal] >= plane - EPSILON && min[normal] < plane - EPSILON) &&
      [first, second].every(
        (axis) => min[axis] < target.max[axis] - EPSILON && max[axis] > target.min[axis] + EPSILON,
      ),
  );
  const middles = (axis: 0 | 1 | 2): number[] => {
    const values = [target, ...covers]
      .flatMap(({ min, max }) => [min[axis], max[axis]])
      .map((value) => Math.min(target.max[axis], Math.max(target.min[axis], value)));
    const edges = [...new Set(values)].sort((left, right) => left - right);
    return edges.slice(1).map((edge, index) => (edge + edges[index]!) / 2);
  };
  const seconds = middles(second);
  return middles(first).every((u) =>
    seconds.every((v) =>
      covers.some(
        ({ min, max }) =>
          u >= min[first] - EPSILON &&
          u <= max[first] + EPSILON &&
          v >= min[second] - EPSILON &&
          v <= max[second] + EPSILON,
      ),
    ),
  );
};

// Parity: overlapping, nested, flush, split and nearly touching boxes match the reference.
{
  let state = 422;
  const next = (limit: number): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * limit);
  };
  // Seams on both sides of the contact tolerance, without landing exactly on it.
  const seams = [0, 0, 0, 0.0000004, -0.0000007, 0.0000019, -0.0000031];
  const coordinate = (limit: number): number => next(limit) + seams[next(seams.length)]!;
  let culled = 0;
  for (let round = 0; round < 60; round += 1) {
    const extent = 3 + (round % 4);
    const boxes = Array.from({ length: 12 + (round % 5) * 12 }, () =>
      box(
        [coordinate(extent), coordinate(extent), coordinate(extent)],
        [1 + next(3), 1 + next(3), 1 + next(3)],
      ),
    );
    const expected = boxes.map((target) =>
      CUBE_FACE_DIRECTIONS.filter((direction) => pairwiseCovered(target, boxes, direction)),
    );
    culled += expected.flat().length;
    assert.deepEqual(measure(boxes).faces, expected, `round ${round}`);
  }
  assert.ok(culled > 1000, `parity needs real culling, saw ${culled} faces`);
}

// Direct split parity: pin the pre-change leaf membership and stable order, not just hit sets.
type NumberedBox = AxisBox & { readonly id: number };

const leafIds = (tree: BoxTree<NumberedBox>): readonly (readonly number[])[] =>
  'entries' in tree
    ? [tree.entries.map(({ id }) => id)]
    : [...leafIds(tree.left), ...leafIds(tree.right)];

const assertSplitParity = (
  entries: readonly NumberedBox[],
  expected: readonly (readonly number[])[],
): void => {
  const tree = assertBoxPartitions(entries.length, 1, () => buildBoxTree(Object.freeze(entries)));
  assert.deepEqual(leafIds(tree), expected);
  for (const query of [
    box([-1, -1, -1], [100, 100, 100]),
    box([0, 0, 0], [0, 0, 0]),
    box([4, 4, 4], [3, 3, 3]),
    box([100, 100, 100], [1, 1, 1]),
  ]) {
    const accepts = ({ min, max }: AxisBox): boolean =>
      min.every((value, axis) => value <= query.max[axis]! && max[axis]! >= query.min[axis]!);
    const matches = expected
      .flat()
      .filter((id) => entries.some((entry) => entry.id === id && accepts(entry)));
    for (const stop of [false, true]) {
      const seen: number[] = [];
      const stopped = searchBoxTree(tree, {
        accepts,
        visit: ({ id }) => {
          seen.push(id);
          return stop;
        },
        onSearchVisit: undefined,
      });
      assert.equal(stopped, stop && matches.length > 0);
      assert.deepEqual(seen, stop ? matches.slice(0, 1) : matches);
    }
  }
};

const identical = Array.from({ length: 17 }, (_, id) => ({ ...box([0, 0, 0], [4, 4, 4]), id }));
const sparse = identical.map(({ id }) => ({ ...box([0, id * 4, 0], [1, 1, 1]), id }));
const overlapping = identical.map(({ id }) => ({
  ...box(
    [(id * 7) % 11, (id * 13) % 9, (id * 3) % 7],
    [4 + (id % 5), 4 + ((id * 2) % 5), 4 + ((id * 3) % 5)],
  ),
  id,
}));
const permute = (entries: readonly NumberedBox[]): NumberedBox[] =>
  entries.map((_, index) => entries[(index * 7) % entries.length]!);
const naturalLeaves = [
  [0, 1, 2, 3, 4, 5, 6, 7],
  [8, 9, 10, 11],
  [12, 13, 14, 15, 16],
];
assertSplitParity(identical, naturalLeaves);
assertSplitParity(permute(identical), [
  [0, 7, 14, 4, 11, 1, 8, 15],
  [5, 12, 2, 9],
  [16, 6, 13, 3, 10],
]);
assertSplitParity(sparse, naturalLeaves);
assertSplitParity(permute(sparse), naturalLeaves);
assertSplitParity(overlapping, [
  [0, 11, 5, 16, 8, 10, 2, 13],
  [9, 7, 14, 12],
  [3, 1, 15, 6, 4],
]);
assertSplitParity(permute(overlapping), [
  [0, 11, 8, 5, 16, 2, 13, 10],
  [9, 7, 14, 12],
  [3, 1, 15, 6, 4],
]);
// Leaf threshold and odd-sized first split; freezing every input catches in-place sorting.
for (const count of [0, 1, 8]) {
  const entries = sparse.slice(0, count).reverse();
  assertSplitParity(entries, [entries.map(({ id }) => id)]);
}
assertSplitParity(sparse.slice(0, 9).reverse(), [
  [0, 1, 2, 3],
  [4, 5, 6, 7, 8],
]);

const assertScales = (
  label: string,
  layout: (count: number) => readonly AxisBox[],
  check: (faces: readonly (readonly CubeFaceDirection[])[]) => void,
): void => {
  const visits = [1024, 4096].map((count) => {
    const boxes = layout(count);
    const { faces, visitsPerCube } = assertBoxPartitions(boxes.length, PARENTS.length, () =>
      measure(boxes),
    );
    check(faces);
    assert.ok(visitsPerCube < 600, `${label}: ${count} cubes visited ${visitsPerCube} each`);
    return visitsPerCube;
  });
  assert.ok(visits[1]! < visits[0]! * 1.5, `${label}: visits per cube grew ${visits.join(' -> ')}`);
};

const assertExposed = (faces: readonly (readonly CubeFaceDirection[])[]): void =>
  assert.equal(faces.flat().length, 0);

// Sparse siblings that share an X span: a sweep along X would keep every one of them.
assertScales(
  'equal X, disjoint Y',
  (count) => Array.from({ length: count }, (_, i) => box([0, (count - i) * 2, 0], [1, 1, 1])),
  assertExposed,
);
assertScales(
  'equal X, disjoint Y and Z',
  (count) =>
    Array.from({ length: count }, (_, i) => box([0, (i % 32) * 2, (i >> 5) * 2], [1, 1, 1])),
  assertExposed,
);
assertScales(
  'tiny disjoint Y, wide overlapping Z',
  (count) =>
    Array.from({ length: count }, (_, i) => {
      const y = (i % 2 === 0 ? 1 : -1) * (i / 10000);
      return box([0, y, 0], [1, 0.00005, i + 1]);
    }),
  assertExposed,
);
assertScales(
  'tiny disjoint X and Y, wide overlapping Z',
  (count) =>
    Array.from({ length: count }, (_, i) => {
      const sign = i % 2 === 0 ? 1 : -1;
      const offset = sign * (i / 10000);
      return box([offset, offset, 0], [0.00005, 0.00005, i + 1]);
    }),
  assertExposed,
);

// Dense siblings that all overlap each other.
assertScales(
  'coincident',
  (count) => Array.from({ length: count }, () => box([0, 0, 0], [1, 1, 1])),
  assertExposed,
);
assertScales(
  'staggered',
  (count) => Array.from({ length: count }, (_, i) => box([i, i, i], [count, count, count])),
  assertExposed,
);
assertScales(
  'nested',
  (count) =>
    Array.from({ length: count }, (_, i) => {
      const size = 2 * i + 2;
      return box([-i, -i, -i], [size, size, size]);
    }),
  (faces) => {
    assert.ok(faces.slice(0, -1).every((hidden) => hidden.length === 6));
    assert.deepEqual(faces.at(-1), []);
  },
);

// A slab under offset rows of tiles: each tile has one full cover and the slab has only split covers.
const tiledSlab = (count: number): AxisBox[] => {
  const rows = count / 32;
  const tiles = Array.from({ length: count }, (_, i) => {
    const row = i >> 5;
    return box([(i % 32) * 2 - (row % 2), 0, row], [2, 1, 1]);
  });
  return [box([0, -1, 0], [63, 1, rows]), ...tiles];
};
assertScales('split cover', tiledSlab, (faces) => {
  assert.deepEqual(faces[0], ['up']);
  assert.ok(faces[34]!.includes('down'), 'Interior tiles rest fully on the slab.');
});
assert.deepEqual(
  measure(tiledSlab(1024).filter((_, index) => index !== 500)).faces[0],
  [],
  'One missing tile must expose the slab.',
);

console.log('cube cover scale: split parity, bounded searches and partition allocations ok');

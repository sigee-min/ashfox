import assert from 'node:assert/strict';
import type { PlayableCollider } from '../../src/compiler/structure/contract';
import {
  clearCellsToWorld,
  mergeCoplanarColliders,
  mergeInteriorColliders,
  type InteriorColliderInput,
} from '../../src/compiler/structure/meta/colliderMerge';
import type { Vec3 } from '../../src/model/identity';

const box = (
  from: Vec3,
  to: Vec3,
  material: PlayableCollider['material'] = 'stone',
): PlayableCollider => ({ from, to, material });

const interior = (boxes: readonly PlayableCollider[], prop = false): InteriorColliderInput[] =>
  boxes.map((collider, i) => ({
    ...collider,
    roomIndex: 0,
    id: prop ? `prop:${i}` : `piece_${i}`,
    tag: 'bench',
  }));

// Two equally good pairs compete for the corner. Full blocks choose the first;
// interiors choose the last. The leftover wing cannot merge after that choice.
const corner = box([0, 0, 0], [1, 1, 1]);
const xWing = box([1, 0, 0], [3, 1, 1]);
const zWing = box([0, 0, 1], [1, 1, 3]);
assert.deepEqual(mergeCoplanarColliders([corner, xWing, zWing]), [
  box([0, 0, 0], [3, 1, 1]),
  zWing,
]);
assert.deepEqual(mergeInteriorColliders(interior([corner, xWing, zWing]), []), [
  box([0, 0, 0], [1, 1, 3]),
  xWing,
]);

// The earlier pair initially differs in span. A later merge makes it eligible.
const row = box([0, 0, 0], [2, 1, 1]);
const left = box([0, 0, 1], [1, 1, 2]);
const right = box([1, 0, 1], [2, 1, 2]);
assert.deepEqual(mergeCoplanarColliders([row, left, right]), [box([0, 0, 0], [2, 1, 2])]);
assert.deepEqual(mergeCoplanarColliders([corner, box([1.000005, 0.000005, 0], [2, 1, 1])]), [
  box([0, 0, 0], [2, 1, 1]),
]);

// Equal-score chain merges invalidate a candidate's partner without changing
// its priority. Each replacement must still compete with the remaining pairs.
const chain = Array.from({ length: 8 }, (_, x) => box([x, 0, 0], [x + 1, 1, 1]));
assert.deepEqual(mergeInteriorColliders(interior(chain), []), [box([0, 0, 0], [8, 1, 1])]);

const compact = [
  box([0, 0, 0], [0.25, 1, 0.25]),
  box([0.5, 0, 0], [0.75, 1, 0.5], 'metal'),
  box([0.25, 0, 0], [0.5, 1, 0.5], 'wood'),
];
assert.deepEqual(mergeInteriorColliders(interior(compact, true), []), [
  box([0, 0, 0], [0.75, 1, 0.5], 'wood'),
]);

// A half-grid walkway cell is clear of both parts. It intersects their union
// in the second metre of headroom, and touching the headroom limit is allowed.
const clear = clearCellsToWorld([[0, 0, 0]], 0.5, 0.5);
const diagonal = (y: number): PlayableCollider[] => [
  box([-1, y, -0.5], [-0.5, y + 1, 0]),
  box([-0.5, y, -1], [0, y + 1, -0.5]),
];
assert.deepEqual(mergeInteriorColliders(interior(diagonal(1.5), true), clear), diagonal(1.5));
assert.deepEqual(mergeInteriorColliders(interior(diagonal(2), true), clear), [
  box([-1, 2, -1], [0, 3, 0]),
]);

interface CoordinateReads {
  count: number;
}

const watched = (coords: Vec3, reads: CoordinateReads): Vec3 => {
  const tuple: [number, number, number] = [...coords];
  for (const axis of [0, 1, 2] as const) {
    Object.defineProperty(tuple, axis, {
      get: () => {
        reads.count += 1;
        if (reads.count > 2_000_000) throw new Error('Spatial query exceeded its read budget');
        return coords[axis];
      },
    });
  }
  return tuple;
};

const measure = (side: number) => {
  const bounds = { count: 0 };
  const walk = { count: 0 };
  const cells: Vec3[] = [];
  const pieces: PlayableCollider[] = [];
  const expected: PlayableCollider[] = [];
  for (let z = 0; z < side * 4; z += 4) {
    for (let x = 0; x < side * 4; x += 4) {
      pieces.push(box(watched([x, 0, z], bounds), watched([x + 1, 1, z + 1], bounds)));
      pieces.push(box(watched([x + 1, 0, z], bounds), watched([x + 2, 1, z + 1], bounds)));
      expected.push(box([x, 0, z], [x + 2, 1, z + 1]));
      cells.push(watched([x + 3, 0, z + 2], walk));
    }
  }
  const coplanar = mergeCoplanarColliders(pieces);
  const coplanarReads = bounds.count;
  bounds.count = 0;
  const inside = mergeInteriorColliders(interior(pieces), cells);
  const interiorReads = bounds.count;
  assert.deepEqual(coplanar, expected);
  assert.deepEqual(inside, expected);
  return { coplanar: coplanarReads, interior: interiorReads, walkway: walk.count };
};

// Quadruple the number of pieces and clear cells. Allow room for logarithmic
// tree traversal, while rejecting quadratic scans without a wall-clock threshold.
const small = measure(12);
const large = measure(24);
for (const metric of ['coplanar', 'interior', 'walkway'] as const) {
  assert.ok(small[metric] > 0);
  assert.ok(large[metric] < small[metric] * 7, `${metric}: ${small[metric]} → ${large[metric]}`);
}

console.log('indexed structure collider merge tests ok');

import assert from 'node:assert/strict';

import { compileOpaqueCubeFaceOcclusion } from '../../src/export/occlusion/cube';
import {
  CUBE_FACE_DIRECTIONS,
  type CubeFaceDirection,
  type CubeNode,
  type ProjectDocument,
  type SceneNode,
  type Vec3,
} from '../../src/model';
import { canonicalRotatePoint } from '../../src/model/transform';
import { createProjectDocument } from '../../src/project/create';

interface CubeSpec {
  readonly id: string;
  readonly from: Vec3;
  readonly to: Vec3;
  readonly parentId?: string | null;
  readonly inflate?: number;
  readonly rotation?: Vec3;
  readonly pivot?: Vec3;
  readonly position?: Vec3;
}

const opaqueFace = {
  enabled: true,
  textureId: 'atlas',
  uv: [0, 0, 4, 4] as [number, number, number, number],
};

const cube = (spec: CubeSpec): CubeNode => ({
  id: spec.id,
  name: spec.id,
  kind: 'cube',
  parentId: spec.parentId === undefined ? 'arm' : spec.parentId,
  visible: true,
  geometryMode: 'axis-box',
  bounds: { from: spec.from, to: spec.to },
  inflate: spec.inflate ?? 0,
  mirror: false,
  boxUv: false,
  transform: {
    position: spec.position ?? [0, 0, 0],
    rotation: spec.rotation ?? [0, 0, 0],
    scale: [1, 1, 1],
    pivot: spec.pivot ?? [0, 0, 0],
  },
  faces: {
    north: { ...opaqueFace },
    south: { ...opaqueFace },
    east: { ...opaqueFace },
    west: { ...opaqueFace },
    up: { ...opaqueFace },
    down: { ...opaqueFace },
  },
});

const bone = (id: string): SceneNode => ({
  id,
  name: id,
  kind: 'bone',
  parentId: null,
  visible: true,
  transform: { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1], pivot: [0, 0, 0] },
});

const documentOf = (cubes: readonly CubeSpec[]): ProjectDocument => {
  const base = createProjectDocument({
    id: 'occlusion',
    name: 'occlusion',
    revision: 'r1',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  const nodes: Record<string, SceneNode> = { arm: bone('arm'), shield: bone('shield') };
  for (const spec of cubes) nodes[spec.id] = cube(spec);
  return {
    ...base,
    scene: {
      roots: Object.values(nodes)
        .filter((node) => node.parentId === null)
        .map((node) => node.id),
      nodes,
    },
    textures: {
      atlas: {
        id: 'atlas',
        name: 'atlas',
        width: 16,
        height: 16,
        source: { bucket: 'test', key: 'atlas.png', contentType: 'image/png', contentHash: 'x' },
        visible: true,
        sampling: 'nearest',
        colorSpace: 'srgb',
        renderMode: 'default',
        renderSides: 'auto',
        raster: { background: '#6c7685', backgroundAlpha: 255, canvasDetails: [] },
      },
    },
  };
};

const FACE_FRAME: Record<CubeFaceDirection, { axis: 0 | 1 | 2; sign: 1 | -1 }> = {
  north: { axis: 2, sign: -1 },
  south: { axis: 2, sign: 1 },
  east: { axis: 0, sign: 1 },
  west: { axis: 0, sign: -1 },
  up: { axis: 1, sign: 1 },
  down: { axis: 1, sign: -1 },
};

/** R^-1 v = R^T v, with R's columns taken from the canonical rotation of the basis vectors. */
const inverseRotation = (point: Vec3, rotation: Vec3): Vec3 => {
  const columns = (
    [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ] as const
  ).map((basis) => canonicalRotatePoint([...basis] as Vec3, rotation));
  return [
    columns[0][0] * point[0] + columns[0][1] * point[1] + columns[0][2] * point[2],
    columns[1][0] * point[0] + columns[1][1] * point[1] + columns[1][2] * point[2],
    columns[2][0] * point[0] + columns[2][1] * point[1] + columns[2][2] * point[2],
  ];
};

/** Parent-frame position of a cube-local point, matching every exporter: pivot + position + R(p - pivot). */
const toParent = (node: CubeNode, point: Vec3): Vec3 => {
  const { pivot, position, rotation } = node.transform;
  const rotated = canonicalRotatePoint(
    [point[0] - pivot[0], point[1] - pivot[1], point[2] - pivot[2]],
    rotation,
  );
  return [
    rotated[0] + pivot[0] + position[0],
    rotated[1] + pivot[1] + position[1],
    rotated[2] + pivot[2] + position[2],
  ];
};

const insideCube = (node: CubeNode, world: Vec3): boolean => {
  if (node.geometryMode !== 'axis-box') return false;
  const { pivot, position, rotation } = node.transform;
  const relative: Vec3 = [
    world[0] - pivot[0] - position[0],
    world[1] - pivot[1] - position[1],
    world[2] - pivot[2] - position[2],
  ];
  const local = inverseRotation(relative, rotation).map((value, axis) => value + pivot[axis]!);
  return local.every(
    (value, axis) =>
      value >= node.bounds.from[axis]! - node.inflate - 1e-9 &&
      value <= node.bounds.to[axis]! + node.inflate + 1e-9,
  );
};

/** Independent world-space oracle: every culled face must be buried in another sibling volume. */
const assertCulledFacesBuried = (document: ProjectDocument, label: string): void => {
  const occlusion = compileOpaqueCubeFaceOcclusion(document);
  for (const [id, faces] of occlusion) {
    const target = document.scene.nodes[id] as CubeNode;
    if (target.geometryMode !== 'axis-box') continue;
    const lo = target.bounds.from.map((value) => value - target.inflate);
    const hi = target.bounds.to.map((value) => value + target.inflate);
    for (const direction of faces) {
      const { axis, sign } = FACE_FRAME[direction];
      const others = [0, 1, 2].filter((value) => value !== axis);
      for (let u = 0; u < 5; u += 1) {
        for (let v = 0; v < 5; v += 1) {
          const local = [0, 0, 0] as [number, number, number];
          local[axis] = (sign > 0 ? hi[axis]! : lo[axis]!) + sign * 1e-4;
          local[others[0]!] =
            lo[others[0]!]! + ((hi[others[0]!]! - lo[others[0]!]!) * (u + 0.5)) / 5;
          local[others[1]!] =
            lo[others[1]!]! + ((hi[others[1]!]! - lo[others[1]!]!) * (v + 0.5)) / 5;
          const world = toParent(target, local);
          const buried = Object.values(document.scene.nodes).some(
            (node) =>
              node.kind === 'cube' &&
              node.id !== id &&
              node.parentId === target.parentId &&
              insideCube(node, world),
          );
          assert.ok(buried, `${label}: ${id}.${direction} culled while visible at ${world}`);
        }
      }
    }
  }
};

const culled = (cubes: readonly CubeSpec[], label: string) => {
  const document = documentOf(cubes);
  assertCulledFacesBuried(document, label);
  const occlusion = compileOpaqueCubeFaceOcclusion(document);
  return (id: string): readonly CubeFaceDirection[] => [...(occlusion.get(id) ?? [])].sort();
};

// Baseline: flush unrotated cubes keep their existing contact culling.
{
  const faces = culled(
    [
      { id: 'a', from: [0, 0, 0], to: [4, 4, 4] },
      { id: 'b', from: [4, 0, 0], to: [8, 4, 4] },
    ],
    'flush',
  );
  assert.deepEqual(faces('a'), ['east']);
  assert.deepEqual(faces('b'), ['west']);
}

// Equal positive inflate overlaps by 2*inflate; both interior faces are buried.
{
  const faces = culled(
    [
      { id: 'a', from: [0, 0, 0], to: [4, 4, 4], inflate: 0.5 },
      { id: 'b', from: [4, 0, 0], to: [8, 4, 4], inflate: 0.5 },
    ],
    'inflated pair',
  );
  assert.deepEqual(faces('a'), ['east']);
  assert.deepEqual(faces('b'), ['west']);
}

// Inflated armor plate partial-overlap guard: the plate's oversized face must stay visible.
{
  const faces = culled(
    [
      { id: 'plate', from: [0, 0, 0], to: [4, 4, 4], inflate: 0.5 },
      { id: 'body', from: [4, 0, 0], to: [8, 4, 4] },
    ],
    'inflated partial overlap',
  );
  assert.deepEqual(faces('plate'), [], 'Inflated rim extends past the body silhouette.');
  assert.deepEqual(faces('body'), ['west'], 'Body face is fully inside the inflated plate.');
}

// Negative inflate opens a gap: nothing at the former seam may be culled.
{
  const faces = culled(
    [
      { id: 'a', from: [0, 0, 0], to: [4, 4, 4], inflate: -0.5 },
      { id: 'b', from: [4, 0, 0], to: [8, 4, 4] },
    ],
    'deflated gap',
  );
  assert.deepEqual(faces('a'), []);
  assert.deepEqual(faces('b'), []);
}

// Inflated face coplanar with a sibling face (no outward extent) never culls: no z-fight removal.
{
  const faces = culled(
    [
      { id: 'a', from: [0, 0, 0], to: [4, 4, 4], inflate: 1 },
      { id: 'b', from: [-1, -1, 5], to: [5, 5, 9] },
    ],
    'inflated coplanar contact',
  );
  assert.deepEqual(faces('a'), ['south']);
  assert.deepEqual(faces('b'), ['north']);
  const sidesOnly = culled(
    [
      { id: 'a', from: [0, 0, 0], to: [4, 4, 4], inflate: 1 },
      { id: 'b', from: [-1, 5, -1], to: [5, 9, 5], inflate: 0 },
      { id: 'c', from: [-1, -1, -1], to: [5, 5, 5] },
    ],
    'coincident inflated box',
  );
  assert.deepEqual(sidesOnly('a'), ['up'], 'Coincident boxes never cull each other.');
  assert.deepEqual(sidesOnly('c'), ['up']);
}

// Reversed endpoints with inflate are emitted unsorted by exporters and must not occlude.
{
  const faces = culled(
    [
      { id: 'a', from: [4, 0, 0], to: [0, 4, 4], inflate: 0.25 },
      { id: 'b', from: [4, 0, 0], to: [8, 4, 4] },
    ],
    'reversed inflate',
  );
  assert.deepEqual(faces('a'), []);
  assert.deepEqual(faces('b'), []);
}

// Shared rotated frame: same parent, same Euler rotation and pivot (pauldron stack).
{
  const rotation: Vec3 = [0, 0, 22.5];
  const faces = culled(
    [
      { id: 'a', from: [0, 0, 0], to: [4, 4, 4], rotation, pivot: [2, 2, 2] },
      { id: 'b', from: [4, 0, 0], to: [8, 4, 4], rotation, pivot: [2, 2, 2] },
      { id: 'rivet', from: [1, 1, 1], to: [3, 3, 3], rotation, pivot: [2, 2, 2], inflate: 0.25 },
    ],
    'shared rotated frame',
  );
  assert.deepEqual(faces('a'), ['east']);
  assert.deepEqual(faces('b'), ['west']);
  assert.deepEqual(faces('rivet'), [...CUBE_FACE_DIRECTIONS].sort(), 'Contained rivet is hidden.');
}

// Pivot-aware alignment: different pivots inside the same rotated frame.
{
  const rotation: Vec3 = [15, 30, 0];
  const pivotB: Vec3 = [4, 0, 0];
  const rotatedPivot = canonicalRotatePoint(pivotB, rotation);
  const position: Vec3 = [
    rotatedPivot[0] - pivotB[0],
    rotatedPivot[1] - pivotB[1],
    rotatedPivot[2] - pivotB[2],
  ];
  const aligned = culled(
    [
      { id: 'a', from: [0, 0, 0], to: [4, 4, 4], rotation },
      { id: 'b', from: [4, 0, 0], to: [8, 4, 4], rotation, pivot: pivotB, position },
    ],
    'pivot aligned',
  );
  assert.deepEqual(aligned('a'), ['east']);
  assert.deepEqual(aligned('b'), ['west']);
  const misaligned = culled(
    [
      { id: 'a', from: [0, 0, 0], to: [4, 4, 4], rotation },
      { id: 'b', from: [4, 0, 0], to: [8, 4, 4], rotation, pivot: pivotB },
    ],
    'pivot misaligned',
  );
  assert.deepEqual(misaligned('a'), [], 'Pivot offset slides the sibling off the shared face.');
}

// Non-shared frame guards: different rotation, unrotated sibling, or a different parent.
for (const [label, other] of [
  ['different rotation', { rotation: [0, 0, 45] as Vec3 }],
  ['unrotated sibling', { rotation: [0, 0, 0] as Vec3 }],
  ['different parent', { rotation: [0, 0, 22.5] as Vec3, parentId: 'shield' }],
] as const) {
  const faces = culled(
    [
      { id: 'a', from: [0, 0, 0], to: [4, 4, 4], rotation: [0, 0, 22.5] },
      { id: 'b', from: [4, 0, 0], to: [8, 4, 4], ...other },
    ],
    label,
  );
  assert.deepEqual(faces('a'), [], `${label}: no cross-frame culling`);
  assert.deepEqual(faces('b'), [], `${label}: no cross-frame culling`);
}

// Hinge seam: rotated cubes touching along one edge only keep every face.
{
  const rotation: Vec3 = [0, 45, 0];
  const faces = culled(
    [
      { id: 'a', from: [0, 0, 0], to: [4, 4, 4], rotation },
      { id: 'b', from: [4, 4, 0], to: [8, 8, 4], rotation },
    ],
    'hinge',
  );
  assert.deepEqual(faces('a'), []);
  assert.deepEqual(faces('b'), []);
}

// Loose cubes grouped for compact targets still respect rotated frames.
{
  const document = documentOf([
    { id: 'a', from: [0, 0, 0], to: [4, 4, 4], parentId: null, rotation: [0, 22.5, 0] },
    { id: 'b', from: [4, 0, 0], to: [8, 4, 4], parentId: null, rotation: [0, 22.5, 0] },
    { id: 'c', from: [8, 0, 0], to: [12, 4, 4], parentId: null },
  ]);
  const occlusion = compileOpaqueCubeFaceOcclusion(document, { groupLooseCubes: true });
  assert.deepEqual([...(occlusion.get('a') ?? [])], ['east']);
  assert.deepEqual([...(occlusion.get('b') ?? [])], ['west']);
  assert.equal(occlusion.has('c'), false, 'Unrotated loose cube is a different frame.');
  assert.equal(
    compileOpaqueCubeFaceOcclusion(document).size,
    0,
    'Ungrouped loose cubes stay apart.',
  );
}

console.log('cube occlusion: inflate, shared rotated frames, pivot alignment, and guards ok');

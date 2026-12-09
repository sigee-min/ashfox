import assert from 'node:assert/strict';

import type { AxisCubeNode, ProjectDocument, SceneNode, TextureAsset, Vec3 } from '../../src/model';
import { createProjectDocument } from '../../src/project/create';
import { findFullyOccludedCubes } from '../../src/sceneOcclusion';
import { validateProjectDocument } from '../../src/validation/project/validate';

const transform = {
  position: [0, 0, 0],
  rotation: [0, 0, 0],
  scale: [1, 1, 1],
  pivot: [0, 0, 0],
} satisfies AxisCubeNode['transform'];

const cube = (
  id: string,
  from: Vec3,
  to: Vec3,
  { transparent = false, ...overrides }: Partial<AxisCubeNode> & { transparent?: boolean } = {},
): AxisCubeNode => {
  const face = {
    enabled: true,
    textureId: transparent ? 'clear' : 'solid',
    uv: [0, 0, 4, 4],
  } satisfies AxisCubeNode['faces']['up'];
  return {
    id,
    name: id,
    kind: 'cube',
    parentId: 'shell',
    visible: true,
    geometryMode: 'axis-box',
    bounds: { from, to },
    inflate: 0,
    mirror: false,
    boxUv: false,
    transform,
    faces: { north: face, south: face, east: face, west: face, up: face, down: face },
    ...overrides,
  };
};

const bone = (id: string, visible = true): SceneNode => ({
  id,
  name: id,
  kind: 'bone',
  parentId: null,
  visible,
  transform,
});

const texture = (id: string, backgroundAlpha: 0 | 255): TextureAsset => ({
  id,
  name: id,
  width: 16,
  height: 16,
  source: { bucket: 'test', key: id, contentType: 'image/png', contentHash: 'x' },
  visible: true,
  sampling: 'nearest',
  colorSpace: 'srgb',
  renderMode: 'default',
  renderSides: 'auto',
  raster: { background: '#6c7685', backgroundAlpha, canvasDetails: [] },
});

const documentOf = (cubes: readonly AxisCubeNode[]): ProjectDocument => {
  const nodes = [bone('shell'), bone('other'), bone('hidden', false), ...cubes];
  return {
    ...createProjectDocument({
      id: 'occlusion',
      name: 'Occlusion',
      revision: 'r1',
      createdAt: '2026-01-01T00:00:00.000Z',
    }),
    scene: {
      roots: nodes.filter((node) => node.parentId === null).map((node) => node.id),
      nodes: Object.fromEntries(nodes.map((node) => [node.id, node])),
    },
    textures: { solid: texture('solid', 255), clear: texture('clear', 0) },
  };
};

const boundaries = [
  cube('z_outer', [0, 0, 0], [8, 8, 8]),
  cube('b_middle', [1, 1, 1], [4, 4, 4]),
  cube('a_middle', [1, 1, 1], [4, 4, 4]),
  cube('touching', [2, 2, 1], [4, 3, 2]),
  cube('transparent_outer', [1.8, 1.8, 1], [4, 3.2, 2.2], { transparent: true }),
  cube('transparent_inner', [5, 5, 5], [6, 6, 6], { transparent: true }),
  cube('animated_outer', [4.5, 4.5, 4.5], [6.5, 6.5, 6.5]),
  cube('animated_inner', [6, 6, 6], [7, 7, 7]),
  cube('rotated', [6, 6, 6], [7, 7, 7], { transform: { ...transform, rotation: [0, 90, 0] } }),
  cube('foreign', [0, 0, 0], [1, 1, 1], { parentId: 'other' }),
  cube('hidden_outer', [-2, -2, -2], [20, 20, 20], { parentId: 'hidden' }),
  cube('hidden_inner', [2, 2, 2], [3, 3, 3], { parentId: 'hidden' }),
  cube('disjoint', [8, 0, 0], [9, 1, 1]),
  cube('epsilon_outer', [20.0000005, 0, 0], [24, 4, 4]),
  cube('epsilon_inner', [20, 1, 1], [21, 2, 2]),
  cube('outside_epsilon', [19.999999, 3, 3], [21, 4, 4]),
  cube('near_volume_a', [30.00000025, 0, 0], [30.99999975, 1, 1]),
  cube('near_volume_b', [30, 0, 0], [31, 1, 1]),
];
const boundaryDocument: ProjectDocument = {
  ...documentOf(boundaries),
  animations: {
    motion: {
      id: 'motion',
      name: 'Motion',
      durationSeconds: 1,
      fps: 24,
      loop: 'once',
      channels: {
        inner: {
          id: 'inner',
          targetNodeId: 'animated_inner',
          property: 'position',
          keys: [{ id: 'inner-key', timeSeconds: 0, value: [0, 0, 0], interpolation: 'linear' }],
        },
        outer: {
          id: 'outer',
          targetNodeId: 'animated_outer',
          property: 'position',
          keys: [{ id: 'outer-key', timeSeconds: 0, value: [0, 0, 0], interpolation: 'linear' }],
        },
      },
      triggers: {},
    },
  },
};
const expected = [
  { innerId: 'a_middle', outerId: 'z_outer' },
  { innerId: 'b_middle', outerId: 'a_middle' },
  { innerId: 'epsilon_inner', outerId: 'epsilon_outer' },
  { innerId: 'near_volume_b', outerId: 'near_volume_a' },
  { innerId: 'touching', outerId: 'a_middle' },
  { innerId: 'transparent_inner', outerId: 'z_outer' },
  { innerId: 'transparent_outer', outerId: 'a_middle' },
];
assert.deepEqual(findFullyOccludedCubes(boundaryDocument), expected);
const boundaryReport = validateProjectDocument(boundaryDocument);
assert.equal(boundaryReport.valid, true, JSON.stringify(boundaryReport.findings, null, 2));
assert.deepEqual(
  boundaryReport.findings
    .filter((finding) => finding.code === 'cube.fully_occluded')
    .map((finding) => finding.entityIds),
  expected.map(({ innerId, outerId }) => [innerId, outerId]),
);

const EPSILON = 0.000001;
const boundsOf = (node: AxisCubeNode) => {
  const min = node.bounds.from.map(
    (value, axis) => value + node.transform.position[axis]! - node.inflate,
  );
  const max = node.bounds.to.map(
    (value, axis) => value + node.transform.position[axis]! + node.inflate,
  );
  const volume = max.reduce((product, high, axis) => product * (high - min[axis]!), 1);
  return { node, min, max, volume };
};

// Pairwise oracle for the identity-transform, visible cubes in the generated fixture.
const pairwise = (cubes: readonly AxisCubeNode[]) => {
  const entries = cubes.map(boundsOf);
  const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return entries
    .sort((a, b) => byId(a.node.id, b.node.id))
    .flatMap((inner) => {
      const outer = entries
        .filter(
          (candidate) =>
            candidate.node.parentId === inner.node.parentId &&
            candidate.node.id !== inner.node.id &&
            candidate.node.faces.up.textureId === 'solid' &&
            candidate.volume >= inner.volume - EPSILON &&
            (Math.abs(candidate.volume - inner.volume) > EPSILON ||
              candidate.node.id < inner.node.id) &&
            candidate.min.every((low, axis) => low <= inner.min[axis]! + EPSILON) &&
            candidate.max.every((high, axis) => high >= inner.max[axis]! - EPSILON),
        )
        .sort((a, b) => a.volume - b.volume || byId(a.node.id, b.node.id))[0];
      return outer ? [{ innerId: inner.node.id, outerId: outer.node.id }] : [];
    });
};

const mixed = Array.from({ length: 360 }, (_, i) => {
  const x = (i * 19) % 23;
  const y = (i * 53) % 7;
  const z = (i * 11) % 5;
  const size = 1 + (i % 9);
  return cube(`cube-${i}`, [x, y, z], [x + size, y + size, z + size], {
    parentId: [null, 'shell', 'other'][Math.floor(i / 40) % 3]!,
    transparent: i % 7 === 0,
    inflate: (i % 3) * 0.25,
    transform: { ...transform, position: [i % 5, i % 2, 0] },
  });
});
const reference = pairwise(mixed);
assert.ok(reference.length > 100);
assert.deepEqual(findFullyOccludedCubes(documentOf(mixed)), reference);
assert.deepEqual(findFullyOccludedCubes(documentOf([...mixed].reverse())), reference);

const assertSparseScales = (
  label: string,
  layout: (count: number) => readonly AxisCubeNode[],
): void => {
  const work = (count: number): number => {
    let checks = 0;
    assert.deepEqual(
      findFullyOccludedCubes(documentOf(layout(count)), () => {
        checks += 1;
      }),
      [],
    );
    assert.ok(
      checks > 0 && checks < count * 32,
      `${label}: ${count} siblings visited ${checks} bounds or entries`,
    );
    return checks;
  };
  assert.ok(work(4096) < work(1024) * 6, `${label}: quadrupling siblings must grow work under 6x`);
};

// Every cube overlaps on X and Z, so an X-only sweep would retain every sibling.
assertSparseScales('equal X and Z, disjoint Y', (count) =>
  Array.from({ length: count }, (_, i) => {
    const y = (count - i) * 4;
    return cube(`sparse-${i}`, [0, y, 0], [2, y + 2, 2]);
  }),
);
// Disjoint on a tiny Y span while Z grows linearly across all overlapping siblings.
assertSparseScales('tiny disjoint Y, wide overlapping Z', (count) =>
  Array.from({ length: count }, (_, i) => {
    const y = (i % 2 === 0 ? 1 : -1) * (i / 10000);
    return cube(`wide-z-${i}`, [0, y, 0], [1, y + 0.00005, i + 1]);
  }),
);
assertSparseScales('tiny disjoint X and Y, wide overlapping Z', (count) =>
  Array.from({ length: count }, (_, i) => {
    const offset = (i % 2 === 0 ? 1 : -1) * (i / 10000);
    return cube(`wide-z-xy-${i}`, [offset, offset, 0], [offset + 0.00005, offset + 0.00005, i + 1]);
  }),
);

console.log(
  'scene occlusion: pairwise parity, stable validation findings, and sparse query scaling ok',
);

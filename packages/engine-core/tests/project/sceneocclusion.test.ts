import assert from 'node:assert/strict';

import type { AxisCubeNode, ProjectDocument, SceneNode, TextureAsset, Vec3 } from '../../src/model';
import { createProjectDocument } from '../../src/project/create';
import { findFullyOccludedCubes } from '../../src/sceneOcclusion';
import { createFaceOpacityCheck } from '../../src/textures/faceOpacity';
import { validateProjectDocument } from '../../src/validation/project/validate';
import { assertBoxPartitions } from '../support/boxpartitions';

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
    faces: {
      north: face,
      south: face,
      east: face,
      west: face,
      up: face,
      down: face,
    },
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
  source: {
    bucket: 'test',
    key: id,
    contentType: 'image/png',
    contentHash: 'x',
  },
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
  cube('transparent_outer', [1.8, 1.8, 1], [4, 3.2, 2.2], {
    transparent: true,
  }),
  cube('transparent_inner', [5, 5, 5], [6, 6, 6], { transparent: true }),
  cube('animated_outer', [4.5, 4.5, 4.5], [6.5, 6.5, 6.5]),
  cube('animated_inner', [6, 6, 6], [7, 7, 7]),
  cube('rotated', [6, 6, 6], [7, 7, 7], {
    transform: { ...transform, rotation: [0, 90, 0] },
  }),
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
          keys: [
            {
              id: 'inner-key',
              timeSeconds: 0,
              value: [0, 0, 0],
              interpolation: 'linear',
            },
          ],
        },
        outer: {
          id: 'outer',
          targetNodeId: 'animated_outer',
          property: 'position',
          keys: [
            {
              id: 'outer-key',
              timeSeconds: 0,
              value: [0, 0, 0],
              interpolation: 'linear',
            },
          ],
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
  { innerId: 'near_volume_a', outerId: 'near_volume_b' },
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

// The same atlas has opaque, fully masked and partially masked face regions.
const maskedDocument = () => {
  const cubes: AxisCubeNode[] = [];
  const regions = [
    ['opaque', [4, 4, 0, 0]],
    ['fully_masked', [4, 0, 8, 4]],
    ['partially_masked', [12, 4, 8, 0]],
  ] satisfies [string, NonNullable<AxisCubeNode['faces']['up']['uv']>][];
  for (const [index, [id, uv]] of regions.entries()) {
    const x = index * 10;
    const outer = cube(`${id}_outer`, [x, 0, 0], [x + 8, 8, 8]);
    cubes.push({
      ...outer,
      faces: { ...outer.faces, up: { ...outer.faces.up, uv, rotation: 90 } },
    });
    cubes.push(cube(`${id}_inner`, [x + 2, 2, 2], [x + 4, 4, 4]));
  }
  const document = documentOf(cubes);
  const solid = document.textures.solid!;
  return {
    ...document,
    textures: {
      ...document.textures,
      solid: {
        ...solid,
        raster: {
          ...solid.raster!,
          alphaMasks: [
            { id: 'full_mask', x: 4, y: 0, width: 4, height: 4, bits: '0'.repeat(16) },
            { id: 'one_texel', x: 11, y: 3, width: 1, height: 1, bits: '0' },
          ],
        },
      },
    },
  };
};
const masked = maskedDocument();
const maskedReport = validateProjectDocument(masked);
assert.equal(maskedReport.valid, true, JSON.stringify(maskedReport.findings, null, 2));
assert.deepEqual(
  maskedReport.findings
    .filter((finding) => finding.code === 'cube.fully_occluded')
    .map((finding) => finding.entityIds),
  [['opaque_inner', 'opaque_outer']],
);

const isFaceOpaque = createFaceOpacityCheck(masked);
const face = { enabled: true, textureId: 'solid' };
assert.equal(isFaceOpaque({ ...face, uv: [0, 0, 4, 4] }), true);
assert.equal(isFaceOpaque({ ...face, uv: [4, 4, 0, 0] }), true);
assert.equal(isFaceOpaque({ ...face, uv: [8, 4, 4, 0] }), false);
assert.equal(isFaceOpaque({ ...face, uv: [8, 0, 12, 4] }), false);
assert.equal(isFaceOpaque(face), false);
assert.equal(isFaceOpaque({ ...face, uv: [0.5, 0, 2, 2] }), false);
assert.equal(isFaceOpaque({ ...face, uv: [-1, 0, 2, 2] }), false);
assert.equal(isFaceOpaque({ ...face, uv: [15, 0, 17, 2] }), false);
assert.equal(isFaceOpaque({ ...face, uv: [0, 0, 0, 2] }), false);
const invalidRaster = {
  ...masked,
  textures: {
    ...masked.textures,
    solid: {
      ...masked.textures.solid,
      raster: { ...masked.textures.solid.raster, background: '' },
    },
  },
};
assert.deepEqual(findFullyOccludedCubes(invalidRaster), []);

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
            (candidate.volume > inner.volume ||
              (candidate.volume === inner.volume && byId(candidate.node.id, inner.node.id) < 0)) &&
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

const assertVisitScales = (
  label: string,
  layout: (count: number) => readonly AxisCubeNode[],
): void => {
  const work = (count: number): number => {
    let checks = 0;
    const doc = documentOf(layout(count));
    const result = assertBoxPartitions(count, 1, () => findFullyOccludedCubes(doc, () => ++checks));
    assert.deepEqual(result, []);
    assert.ok(
      checks > 0 && checks < count * 32,
      `${label}: ${count} siblings visited ${checks} bounds or entries`,
    );
    return checks;
  };
  assert.ok(work(4096) < work(1024) * 6, `${label}: quadrupling siblings must grow work under 6x`);
};

// Every cube overlaps on X and Z, so an X-only sweep would retain every sibling.
assertVisitScales('equal X and Z, disjoint Y', (count) =>
  Array.from({ length: count }, (_, i) => {
    const y = (count - i) * 4;
    return cube(`sparse-${i}`, [0, y, 0], [2, y + 2, 2]);
  }),
);
// Disjoint on a tiny Y span while Z grows linearly across all overlapping siblings.
assertVisitScales('tiny disjoint Y, wide overlapping Z', (count) =>
  Array.from({ length: count }, (_, i) => {
    const y = (i % 2 === 0 ? 1 : -1) * (i / 10000);
    return cube(`wide-z-${i}`, [0, y, 0], [1, y + 0.00005, i + 1]);
  }),
);
assertVisitScales('tiny disjoint X and Y, wide overlapping Z', (count) =>
  Array.from({ length: count }, (_, i) => {
    const offset = (i % 2 === 0 ? 1 : -1) * (i / 10000);
    return cube(`wide-z-xy-${i}`, [offset, offset, 0], [offset + 0.00005, offset + 0.00005, i + 1]);
  }),
);

// All boxes overlap without containing each other, exercising six split candidates.
assertVisitScales('staggered overlapping boxes', (count) =>
  Array.from({ length: count }, (_, i) =>
    cube(`overlap-${i}`, [i, i, i], [i + count, i + count, i + count]),
  ),
);

// Coincident siblings all contain each other; only rank-aware pruning keeps the search bounded.
const coincidentWork = (count: number): number => {
  const cubes = Array.from({ length: count }, (_, i) => cube(`same-${i}`, [0, 0, 0], [2, 2, 2]));
  const ids = cubes.map((node) => node.id).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  let checks = 0;
  const doc = documentOf([...cubes].reverse());
  const result = assertBoxPartitions(count, 1, () => findFullyOccludedCubes(doc, () => ++checks));
  const expected = ids.slice(1).map((innerId) => ({ innerId, outerId: 'same-0' }));
  assert.deepEqual(result, expected);
  assert.ok(
    checks < count * 64,
    `coincident: ${count} siblings visited ${checks} bounds or entries`,
  );
  return checks;
};
coincidentWork(1);
assert.ok(
  coincidentWork(4096) < coincidentWork(1024) * 6,
  'coincident: quadrupling siblings must grow work under 6x',
);

// Coincident, nested, near-epsilon and transparent-lead clusters keep pairwise ranking parity.
const clustered = Array.from({ length: 240 }, (_, i) => {
  const cluster = i % 12;
  const base = cluster * 10;
  const nested = Math.floor(i / 12) % 4;
  const jitter = ((i % 5) - 2) * 0.0000004;
  return cube(
    `c${cluster}-${(i * 37) % 240}`,
    [base + nested * 0.5 + jitter, nested * 0.5, nested * 0.5],
    [base + 6 - nested * 0.5 - jitter, 6 - nested * 0.5, 6 - nested * 0.5],
    {
      transparent: i % 13 === 0,
      parentId: cluster % 3 === 0 ? 'other' : 'shell',
    },
  );
});
const clusteredReference = pairwise(clustered);
assert.ok(clusteredReference.length > 200);
assert.deepEqual(findFullyOccludedCubes(documentOf(clustered)), clusteredReference);
assert.deepEqual(findFullyOccludedCubes(documentOf([...clustered].reverse())), clusteredReference);

const assertAcyclic = (edges: readonly { innerId: string; outerId: string }[]): void => {
  const next = new Map(edges.map(({ innerId, outerId }) => [innerId, outerId]));
  for (const start of next.keys()) {
    const seen = new Set<string>();
    let current: string | undefined = start;
    while (current !== undefined) {
      assert.equal(seen.has(current), false, `occlusion cycle detected at ${current}`);
      seen.add(current);
      current = next.get(current);
    }
  }
};

const assertCluster = (
  cubes: readonly [AxisCubeNode, AxisCubeNode, AxisCubeNode],
  expectedSpecs: readonly string[],
  survivorId: string,
): void => {
  const expectedEdges = expectedSpecs.map((spec) => {
    const [innerId = '', outerId = ''] = spec.split('->');
    return { innerId, outerId };
  });
  assertAcyclic(expectedEdges);
  for (const i of [0, 1, 2] as const) {
    for (const j of [0, 1, 2].filter((index) => index !== i)) {
      const actual = findFullyOccludedCubes(documentOf([cubes[i]!, cubes[j]!, cubes[3 - i - j]!]));
      assert.deepEqual(actual, expectedEdges);
      assert.ok(!actual.some((edge) => edge.innerId === survivorId));
    }
  }
};

assertAcyclic(reference);
assertAcyclic(clusteredReference);

// Stepped-epsilon, exact-coincident, nested, and distinct-volume clusters stay acyclic and invariant.
assertCluster(
  [
    cube('a', [0, 0, 0], [1, 1, 1]),
    cube('b', [-0.375 * EPSILON, 0, 0], [1 + 0.375 * EPSILON, 1, 1]),
    cube('c', [-0.75 * EPSILON, 0, 0], [1 + 0.75 * EPSILON, 1, 1]),
  ],
  ['a->b', 'b->c'],
  'c',
);
assertCluster(
  [
    cube('z', [0, 0, 0], [2, 2, 2]),
    cube('a', [0, 0, 0], [2, 2, 2]),
    cube('m', [0, 0, 0], [2, 2, 2]),
  ],
  ['m->a', 'z->a'],
  'a',
);
assertCluster(
  [
    cube('inner', [2, 2, 2], [3, 3, 3]),
    cube('mid', [1, 1, 1], [4, 4, 4]),
    cube('outer', [0, 0, 0], [5, 5, 5]),
  ],
  ['inner->mid', 'mid->outer'],
  'outer',
);
assertCluster(
  [
    cube('small', [0, 0, 0], [1, 1, 1]),
    cube('medium', [0, 0, 0], [1.5, 1, 1]),
    cube('large', [0, 0, 0], [2, 1, 1]),
  ],
  ['medium->large', 'small->medium'],
  'large',
);

// A transparent lowest-ID cube never wins, and no equal-volume cube may occlude a lower ID.
assert.deepEqual(
  findFullyOccludedCubes(
    documentOf([
      cube('a', [0, 0, 0], [1, 1, 1], { transparent: true }),
      cube('c', [0, 0, 0], [1, 1, 1]),
      cube('b', [0, 0, 0], [1, 1, 1]),
    ]),
  ),
  [{ innerId: 'c', outerId: 'b' }],
);

// Structurally valid duplicate-ID entries are excluded so no self-edge or ID-collapse cycle occurs.
const dupBase = documentOf([
  cube('dup', [0, 0, 0], [1, 1, 1]),
  cube('mid', [0, 0, 0], [2, 2, 2]),
  cube('clear_inner', [10, 0, 0], [11, 1, 1]),
  cube('clear_outer', [9, -1, -1], [12, 2, 2]),
]);
const duplicateIdDoc: ProjectDocument = {
  ...dupBase,
  scene: {
    ...dupBase.scene,
    nodes: { ...dupBase.scene.nodes, dup_outer: cube('dup', [0, 0, 0], [3, 3, 3]) },
  },
};
const duplicateEdges = findFullyOccludedCubes(duplicateIdDoc);
assertAcyclic(duplicateEdges);
assert.deepEqual(duplicateEdges, [{ innerId: 'clear_inner', outerId: 'clear_outer' }]);
const duplicateReport = validateProjectDocument(duplicateIdDoc);
assert.equal(duplicateReport.valid, false);
assert.deepEqual(
  duplicateReport.findings.filter((f) => f.code === 'cube.fully_occluded').map((f) => f.entityIds),
  [['clear_inner', 'clear_outer']],
);

console.log('scene occlusion: parity, validation, query scaling and split allocations ok');

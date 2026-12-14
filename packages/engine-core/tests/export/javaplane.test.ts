import { analyzeSceneGeometry } from '../../src/audit/model/geometry';
import { buildMinecraftGeometry } from '../../src/export/minecraft/geometry';
import { compileGltfPlanePrimitiveData } from '../../src/export/targets/gltf/mesh/plane';
import { GltfBinaryWriter } from '../../src/export/targets/gltf/mesh/binary';
import assert from 'node:assert/strict';
import { adaptProjectForExport } from '../../src/export/adapter';
import { ProjectExportError } from '../../src/export/contract';
import { javaPlaneBox, lowerJavaPlaneFace } from '../../src/export/minecraft/javaPlane';
import { validateExportTarget } from '../../src/export/pipeline/validate';

import { buildMinecraftJavaModel } from '../../src/export/targets/javaBlock/javaModel';
import type { PlaneNode, ProjectDocument, Vec3 } from '../../src/model';
import { exportProject } from './fixture';

const face = {
  enabled: true,
  textureId: 't',
  uv: [0, 0, 4, 2] as [number, number, number, number],
  rotation: 0 as const,
};
const DEFAULT_BASIS = {
  normal: [0, 0, 1] as Vec3,
  uAxis: [1, 0, 0] as Vec3,
  vAxis: [0, 1, 0] as Vec3,
};
const plane = (basis: { normal: Vec3; uAxis: Vec3; vAxis: Vec3 } = DEFAULT_BASIS): PlaneNode => ({
  id: 'p',
  kind: 'plane',
  name: 'p',
  parentId: null,
  size: [4, 2],
  transform: { position: [2, 3, 5], rotation: [0, 0, 0], scale: [1, 1, 1], pivot: [0, 0, 0] },
  visible: true,
  sidedness: 'double',
  coverageId: 'c',
  basis: { ...basis, orientation: 'normal' as const },
  faces: { front: face, back: face },
});

// Canonical +X/+Y facing +Z basis lowers to an XY south rectangle.
const frontFacing = plane();
assert.deepEqual(javaPlaneBox(frontFacing).from, [2, 3, 5]);
assert.deepEqual(javaPlaneBox(frontFacing).to, [6, 5, 5]);
assert.deepEqual(lowerJavaPlaneFace(frontFacing, javaPlaneBox(frontFacing), 'front'), {
  direction: 'south',
  uv: [0, 0, 4, 2],
  rotation: 0,
});

// A floor plane (normal +Y) must lower to a horizontal element with an up face.
const floor = plane({ normal: [0, 1, 0], uAxis: [0, 0, 1], vAxis: [1, 0, 0] });
const floorBox = javaPlaneBox(floor);
assert.deepEqual(floorBox.from, [2, 3, 5]);
assert.deepEqual(floorBox.to, [4, 3, 9]);
assert.equal(lowerJavaPlaneFace(floor, floorBox, 'front')?.direction, 'up');
assert.equal(lowerJavaPlaneFace(floor, floorBox, 'back')?.direction, 'down');

// Every signed right-handed axis frame has an exact Java lowering whose box is
// flat along the normal and whose front face points along it.
const axes: Vec3[] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];
function checkProjection(node: PlaneNode) {
  const { normal, uAxis, vAxis } = node.basis;
  const expected = [
    [-1, -1],
    [3, -1],
    [3, 1],
    [-1, 1],
  ].map(([u, v]) =>
    normal.map((n, i) => (n ? -2 * n : uAxis[i] ? u! * uAxis[i]! : v! * vAxis[i]!)),
  );
  const parent = {
    name: 'root',
    visible: true,
    parentId: null,
    kind: 'bone' as const,
    id: 'root',
    transform: { ...node.transform, position: [0, 0, 0] as Vec3, scale: [2, 3, 4] as Vec3 },
  };
  for (const orientation of ['normal', 'rotate-90', 'mirror-u', 'mirror-v'] as const) {
    const p: PlaneNode = {
      ...node,
      parentId: 'root',
      transform: { ...node.transform, pivot: [1, 1, 2] },
      basis: { ...node.basis, orientation },
    };
    const scene = { roots: ['root'], nodes: { root: parent, p } };
    const obb = analyzeSceneGeometry(scene, {}).obbs[0]!;
    const faces = compileGltfPlanePrimitiveData({ ...projectionDoc, scene }, p, {
      writer: new GltfBinaryWriter(),
      unitScale: 1,
      materialByTextureId: new Map(),
      singleSidedMaterialByTextureId: new Map(),
    });
    assert.equal(faces.length, 2);
    for (const [side, order] of [
      [0, [0, 1, 2, 3]],
      [1, [1, 0, 3, 2]],
    ] as const) {
      const face = faces[side]!;
      assert.deepEqual(face.indices, [0, 1, 2, 0, 2, 3]);
      assert.deepEqual(
        face.positions,
        order.flatMap((i) => expected[i]!),
      );
      for (const i of order) {
        const offset = [0, 4, 6, 2][i]!;
        const middle = obb.corners[offset]!.map((x, k) => (x + obb.corners[offset + 1]![k]!) / 2);
        assert.deepEqual(
          middle,
          expected[i]!.map((x, k) => (x + [3, 4, 7][k]!) * (k + 2)),
        );
      }
    }
  }
}
const projectionDoc = exportProject().document;
let frames = 0;
for (const uAxis of axes) {
  for (const vAxis of axes) {
    if (uAxis.some((value, index) => value !== 0 && vAxis[index] !== 0)) continue;
    const normal: Vec3 = [
      uAxis[1] * vAxis[2] - uAxis[2] * vAxis[1],
      uAxis[2] * vAxis[0] - uAxis[0] * vAxis[2],
      uAxis[0] * vAxis[1] - uAxis[1] * vAxis[0],
    ];
    const node = plane({ normal, uAxis, vAxis });
    checkProjection(node);
    const box = javaPlaneBox(node);
    const flat = normal.findIndex((value) => value !== 0);
    assert.equal(box.from[flat], box.to[flat]);
    for (const side of ['front', 'back'] as const) {
      const lowered = lowerJavaPlaneFace(node, box, side);
      assert.ok(lowered);
      const sign = side === 'front' ? normal[flat]! : -normal[flat]!;
      const expected = [
        ['west', 'east'],
        ['down', 'up'],
        ['north', 'south'],
      ][flat]![sign > 0 ? 1 : 0];
      assert.equal(lowered.direction, expected);
    }
    frames += 1;
  }
}
assert.equal(frames, 24);
console.log('Java plane export honours the canonical plane basis for all 24 frames');

// End to end through the java_block validator and exporter: the emitted
// element, face key, uv and rotation follow the basis, and the bounds check
// reads the lowered box rather than the basis-less XY rectangle.
const base = projectionDoc;
const textureId = Object.keys(base.textures).sort()[0]!;
const withPlanes = (planes: readonly PlaneNode[]): ProjectDocument => {
  const doc = structuredClone(base) as ProjectDocument;
  const nodes = doc.scene.nodes as Record<string, ProjectDocument['scene']['nodes'][string]>;
  for (const [id, node] of Object.entries(nodes))
    if (node.kind === 'cube' || node.kind === 'plane') delete nodes[id];
  for (const node of planes) nodes[node.id] = node;
  const roots = doc.scene.roots.filter((id) => id in nodes);
  doc.scene = { ...doc.scene, roots: [...roots, ...planes.map((node) => node.id)] };
  return doc;
};
const textured = (node: PlaneNode, id: string): PlaneNode => ({
  ...node,
  id,
  name: id,
  faces: {
    front: { ...face, textureId },
    back: { ...face, textureId, uv: [8, 0, 12, 2] },
  },
});
const javaDoc = (doc: ProjectDocument) =>
  adaptProjectForExport(doc, { target: 'java_block', namespace: 'demo', modelPath: 'plane' });
const validateJava = (doc: ProjectDocument) =>
  validateExportTarget(javaDoc(doc), {
    profileId: 'minecraft.java_block',
    errorMessage: 'Java plane validation failed.',
  });
const wall = plane({ normal: [1, 0, 0], uAxis: [0, 1, 0], vAxis: [0, 0, 1] });
const model = buildMinecraftJavaModel(
  validateJava(withPlanes([textured(floor, 'floor'), textured(wall, 'wall')])).document,
);
assert.deepEqual(model.elements, [
  {
    name: 'floor',
    from: [10, 3, 13],
    to: [12, 3, 17],
    faces: {
      up: { uv: [0, 0, 4, 4], texture: '#base', rotation: 90 },
      down: { uv: [12, 0, 8, 4], texture: '#base', rotation: 90 },
    },
  },
  {
    name: 'wall',
    from: [10, 3, 13],
    to: [10, 7, 15],
    faces: {
      east: { uv: [4, 4, 0, 0], texture: '#base', rotation: 90 },
      // The back face reads the chart mirrored in U, exactly as Bedrock and glTF do.
      west: { uv: [12, 0, 8, 4], texture: '#base', rotation: 90 },
    },
  },
]);

// Only the lowered box overflows: the basis-less XY rectangle of the same
// plane stays inside the Java [-16, 32] element range.
const long = { ...plane(), size: [22, 2] as [number, number] };
validateJava(withPlanes([textured(long, 'flat')]));
const deep = {
  ...plane({ normal: [-1, 0, 0], uAxis: [0, 0, 1], vAxis: [0, 1, 0] }),
  size: [22, 2] as [number, number],
};
assert.throws(
  () => validateJava(withPlanes([textured(deep, 'deep')])),
  (error: unknown) =>
    error instanceof ProjectExportError &&
    error.findings.some(
      (finding) => finding.code === 'format.coordinate_overflow' && finding.path.includes('deep'),
    ),
);
console.log('Java block export lowers basis planes end to end');

// Golden pixel endpoints for an asymmetric chart and its reversal.
for (const [orientation, uv, endpoints] of [
  ['mirror-u', [1, 2, 7, 5], [7, 2, 1, 5]],
  ['mirror-v', [1, 2, 7, 5], [1, 5, 7, 2]],
  ['mirror-u', [7, 5, 1, 2], [1, 5, 7, 2]],
  ['mirror-v', [7, 5, 1, 2], [7, 2, 1, 5]],
] as const) {
  for (const rotation of [0, 90, 180, 270] as const) {
    const chart = { ...face, textureId, uv: [...uv] as typeof face.uv, rotation };
    const node: PlaneNode = {
      ...frontFacing,
      basis: { ...frontFacing.basis, orientation },
      faces: { front: chart, back: chart },
    };
    const doc = { ...base, scene: { ...base.scene, nodes: { [node.id]: node }, roots: [node.id] } };
    const bedrock = buildMinecraftGeometry(doc, {
      formatVersion: '1.21.0',
      identifier: 'geometry.chart',
    })['minecraft:geometry'][0]!.bones[0]!.cubes![0]!.uv;
    assert.ok(!Array.isArray(bedrock));
    const gltf = compileGltfPlanePrimitiveData(doc, node, {
      writer: new GltfBinaryWriter(),
      unitScale: 1,
      materialByTextureId: new Map(),
      singleSidedMaterialByTextureId: new Map(),
    });
    const tex = doc.textures[textureId]!;
    const [l, t, r, b] = endpoints;
    for (const side of ['front', 'back'] as const) {
      const front = side === 'front';
      const entry: NonNullable<typeof bedrock.south> = bedrock[front ? 'south' : 'north']!;
      assert.deepEqual(entry.uv, [l, t]);
      assert.deepEqual(entry.uv_size, [r - l, b - t]);
      assert.equal(entry.uv_rotation ?? 0, rotation);
      const markers = front
        ? [
            [l, b],
            [r, b],
            [r, t],
            [l, t],
          ]
        : [
            [r, b],
            [l, b],
            [l, t],
            [r, t],
          ];
      const expected = markers.map((_, i) => markers[(i + rotation / 90) % 4]!);
      const pixels = Array.from(gltf[front ? 0 : 1]!.uvs!, (n, i) =>
        Math.round(n * (i % 2 ? tex.height : tex.width)),
      );
      assert.deepEqual(pixels, expected.flat());
      const java = lowerJavaPlaneFace(node, javaPlaneBox(node), side)!;
      const [x, y, X, Y] = java.uv;
      const corners = [
        [x, y],
        [x, Y],
        [X, Y],
        [X, y],
      ];
      assert.deepEqual(
        corners.map((_, i) => corners[(i + java.rotation / 90) % 4]),
        [expected[3], ...expected.slice(0, 3)],
      );
    }
  }
}

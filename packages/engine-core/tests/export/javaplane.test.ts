import assert from 'node:assert/strict';
import { adaptProjectForExport } from '../../src/export/adapter';
import { ProjectExportError } from '../../src/export/contract';
import { javaPlaneBox, lowerJavaPlaneFace } from '../../src/export/minecraft/javaPlane';
import { validateExportTarget } from '../../src/export/pipeline/validate';
import { buildMinecraftJavaModel } from '../../src/export/targets/javaBlock/exporter';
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
const base = exportProject().document;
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

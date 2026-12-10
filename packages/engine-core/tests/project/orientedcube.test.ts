import assert from 'node:assert/strict';
import { validateProjectDocument } from '../../src';
import { exactCornerDigest } from '../../src/exactGeometry';
import { IDENTITY_TRANSFORM, type CubeNode } from '../../src/model';
import { createProjectDocument } from '../../src/project/create';
import type { InvariantFinding } from '../../src/validation/contract';
import { validateOrientedCubeAuthority } from '../../src/validation/scene/orientedCube';

type OrientedCube = Extract<CubeNode, { geometryMode: 'oriented-box' }>;
type Corner = OrientedCube['orientedBox']['cornerNumerators'][number];

const face = { enabled: false, textureId: null };
const cube: OrientedCube = {
  id: 'cube',
  name: 'Cube',
  kind: 'cube',
  parentId: null,
  transform: IDENTITY_TRANSFORM,
  visible: true,
  inflate: 0,
  mirror: false,
  boxUv: false,
  faces: { north: face, south: face, east: face, west: face, up: face, down: face },
  geometryMode: 'oriented-box',
  orientedBox: {
    unrotatedFrom: [0, 0, 0],
    unrotatedTo: [1, 1, 1],
    pivot: [0, 0, 0],
    rotation: { axis: 'z', angle22_5Units: 2 },
    cornerDenominator: 1,
    cornerNumerators: [],
    cornerDigest: '',
    faceChartDigest: '',
    coverProofDigest: '',
  },
};

const path = 'scene.nodes.cube';
const findingsFor = (cornerNumerators: readonly Corner[], cornerDigest: string) => {
  const findings: InvariantFinding[] = [];
  validateOrientedCubeAuthority(
    { ...cube, orientedBox: { ...cube.orientedBox, cornerNumerators, cornerDigest } },
    path,
    (finding) => findings.push(finding),
  );
  return findings;
};
const assertInvalidCorners = (findings: readonly InvariantFinding[]) => {
  assert.deepEqual(
    findings.map(({ code, severity, path }) => ({ code, severity, path })),
    [{ code: 'cube.invalid_bounds', severity: 'error', path: `${path}.orientedBox.cornerDigest` }],
  );
};

// The first coordinate has 58 characters and the other 23 have 42 each.
const firstCorner: Corner = ['0'.repeat(58), '0'.repeat(42), '0'.repeat(42)];
const otherCorners = Array.from({ length: 7 }, (_, index): Corner => [
  String(index + 1).padStart(42, '0'),
  '0'.repeat(42),
  '0'.repeat(42),
]);
const atLimit = [firstCorner, ...otherCorners];
const digest = exactCornerDigest(cube.orientedBox.cornerDenominator, atLimit);
assert.deepEqual(findingsFor(atLimit, digest), []);
assertInvalidCorners(findingsFor(atLimit, ''));

const project = createProjectDocument({
  id: 'project',
  name: 'Oriented cube',
  revision: 'local-0001',
  createdAt: '2026-01-01T00:00:00.000Z',
});
const smallCorners = Array.from({ length: 8 }, (_, index): Corner => [
  String(index & 1),
  String((index >> 1) & 1),
  String(index >> 2),
]);
const smallDigest = exactCornerDigest(cube.orientedBox.cornerDenominator, smallCorners);
const documentWithCorners = (cornerNumerators: readonly (readonly string[])[]) => ({
  ...project,
  scene: {
    roots: [cube.id],
    nodes: {
      [cube.id]: {
        ...cube,
        orientedBox: { ...cube.orientedBox, cornerNumerators, cornerDigest: smallDigest },
      },
    },
  },
});
assert.equal(validateProjectDocument(documentWithCorners(smallCorners)).valid, true);

const missingCorner = smallCorners.slice();
Reflect.deleteProperty(missingCorner, 2);
const missingCoordinate = smallCorners.map((corner) => [...corner]);
Reflect.deleteProperty(missingCoordinate[2], 1);

const originalEncode = TextEncoder.prototype.encode;
TextEncoder.prototype.encode = () => {
  throw new Error('Invalid exact corners must be rejected before digest encoding');
};
try {
  const [x, y, z] = firstCorner;
  assertInvalidCorners(findingsFor([[`0${x}`, y, z], ...otherCorners], digest));
  assertInvalidCorners(findingsFor([['invalid', y, z], ...otherCorners], digest));
  for (const corners of [missingCorner, missingCoordinate]) {
    const report = validateProjectDocument(documentWithCorners(corners));
    assert.equal(report.valid, false);
    assertInvalidCorners(report.findings);
  }
} finally {
  TextEncoder.prototype.encode = originalEncode;
}

const documentWithRotation = (rotation: unknown) => ({
  ...project,
  scene: {
    roots: [cube.id],
    nodes: {
      [cube.id]: {
        ...cube,
        orientedBox: {
          ...cube.orientedBox,
          rotation,
          cornerNumerators: smallCorners,
          cornerDigest: smallDigest,
        },
      },
    },
  },
});
const rotationPath = `${path}.orientedBox.rotation`;
for (const axis of ['x', 'y', 'z'] as const) {
  for (const angle22_5Units of [-2, -1, 1, 2] as const) {
    const report = validateProjectDocument(documentWithRotation({ axis, angle22_5Units }));
    assert.equal(report.valid, true, `${axis} ${angle22_5Units}`);
  }
}
const rejectedRotations = [
  [{ axis: ['x'], angle22_5Units: 2 }, `${rotationPath}.axis`],
  [{ axis: 'X', angle22_5Units: 2 }, `${rotationPath}.axis`],
  [{ axis: 'z', angle22_5Units: '2' }, `${rotationPath}.angle22_5Units`],
  [{ axis: 'z', angle22_5Units: true }, `${rotationPath}.angle22_5Units`],
  [{ axis: 'z', angle22_5Units: [1] }, `${rotationPath}.angle22_5Units`],
  [{ axis: 'z', angle22_5Units: 0 }, `${rotationPath}.angle22_5Units`],
  [{ axis: 'z', angle22_5Units: 3 }, `${rotationPath}.angle22_5Units`],
] as const;
for (const [rotation, offendingPath] of rejectedRotations) {
  const report = validateProjectDocument(documentWithRotation(rotation));
  assert.equal(report.valid, false, JSON.stringify(rotation));
  assert.deepEqual(
    report.findings.filter((finding) => finding.severity === 'error').map((f) => f.path),
    [offendingPath],
    JSON.stringify(rotation),
  );
}

import assert from 'node:assert/strict';
import { exactCornerDigest } from '../../src/exactGeometry';
import { IDENTITY_TRANSFORM, type CubeNode } from '../../src/model';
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

const originalEncode = TextEncoder.prototype.encode;
TextEncoder.prototype.encode = () => {
  throw new Error('Invalid exact corners must be rejected before digest encoding');
};
try {
  const [x, y, z] = firstCorner;
  assertInvalidCorners(findingsFor([[`0${x}`, y, z], ...otherCorners], digest));
  assertInvalidCorners(findingsFor([['invalid', y, z], ...otherCorners], digest));
} finally {
  TextEncoder.prototype.encode = originalEncode;
}

import assert from 'node:assert/strict';
import type { Quat } from '../../src/animation/contract';
import type { Vec3 } from '../../src/model/identity';
import { transformObb, type PosedTransform } from '../../src/audit/model/poseObb';
import { buildObbFromBasisPoints, type AuditObb } from '../../src/audit/model/primObb';
import { obbsTouchWithin } from '../../src/audit/model/silhouette';

const EPS = 1e-9;
const QUARTER_TURN_Z: Quat = [0, 0, Math.SQRT1_2, Math.SQRT1_2];
const IDENTITY: Quat = [0, 0, 0, 1];

const box = (id: string, parentId: string | null, min: Vec3, max: Vec3): AuditObb =>
  buildObbFromBasisPoints(
    id,
    parentId,
    min,
    [max[0], min[1], min[2]],
    [min[0], max[1], min[2]],
    [min[0], min[1], max[2]],
    false,
    false,
    false,
    true,
  );

const assertVecClose = (actual: readonly number[], expected: readonly number[], label: string) => {
  assert.equal(actual.length, expected.length, label);
  actual.forEach((v, i) =>
    assert.ok(Math.abs(v - expected[i]!) < EPS, `${label}[${i}]: ${v} != ${expected[i]}`),
  );
};

const sortedCorners = (obb: AuditObb): number[][] =>
  obb.corners
    .map((c) => [...c].map((v) => Math.round(v * 1e6) / 1e6 || 0))
    .sort((a, b) => a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!);

const restWorld = new Map<string, PosedTransform>([
  ['bone', { pos: [0, 0, 0], quat: IDENTITY, scale: [1, 1, 1] }],
]);

// 1. Rotate a 4x1x1 box 90 degrees about Z and translate it: the derived bounds follow the pose.
{
  const posedWorld = new Map<string, PosedTransform>([
    ['bone', { pos: [10, 0, 0], quat: QUARTER_TURN_Z, scale: [1, 1, 1] }],
  ]);
  const posed = transformObb(box('arm', 'bone', [0, 0, 0], [4, 1, 1]), restWorld, posedWorld);
  const expected = box('arm', 'bone', [9, 0, 0], [10, 4, 1]);
  assertVecClose(posed.center, [9.5, 2, 0.5], 'center');
  assertVecClose(posed.aabbMin, expected.aabbMin, 'aabbMin');
  assertVecClose(posed.aabbMax, expected.aabbMax, 'aabbMax');
  assert.deepEqual(sortedCorners(posed), sortedCorners(expected));
  assert.ok(Math.abs(posed.volume - 4) < EPS, `volume ${posed.volume}`);
}

// 2. A posed scale change rescales the volume as 8 * product(half).
{
  const posedWorld = new Map<string, PosedTransform>([
    ['bone', { pos: [0, 0, 0], quat: IDENTITY, scale: [2, 1, 1] }],
  ]);
  const posed = transformObb(box('arm', 'bone', [0, 0, 0], [4, 1, 1]), restWorld, posedWorld);
  assertVecClose(posed.aabbMin, [0, 0, 0], 'scaled aabbMin');
  assertVecClose(posed.aabbMax, [8, 1, 1], 'scaled aabbMax');
  assert.ok(Math.abs(posed.volume - 8) < EPS, `scaled volume ${posed.volume}`);
}

// 3. Contact tests on posed boxes use the posed bounds, not the rest-pose bounds.
{
  const posedWorld = new Map<string, PosedTransform>([
    ['bone', { pos: [10, 0, 0], quat: QUARTER_TURN_Z, scale: [1, 1, 1] }],
  ]);
  const posed = transformObb(box('arm', 'bone', [0, 0, 0], [4, 1, 1]), restWorld, posedWorld);
  const nearPosed = box('hand', null, [9, 4, 0], [10, 5, 1]);
  const nearRest = box('rest', null, [4, 0, 0], [5, 1, 1]);
  assert.equal(obbsTouchWithin(posed, nearPosed, 0.05), true);
  assert.equal(obbsTouchWithin(posed, nearRest, 0.05), false);
}

console.log('posed OBB bounds ok');

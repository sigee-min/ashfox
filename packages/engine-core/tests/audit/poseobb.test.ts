import assert from 'node:assert/strict';
import { quatFromEulerXyzDeg } from '../../src/animation/quat';
import { composeWorldPose, worldPoseFromTrs } from '../../src/animation/worldPose';
import { transformObb, type PosedTransform } from '../../src/audit/model/poseObb';
import { obbPenetrationDepth, obbsTouchWithin } from '../../src/audit/model/shearedBox';
import {
  EPS,
  IDENTITY,
  QUARTER_TURN_Z,
  assertVecClose,
  box,
  sortedCorners,
} from './poseobbfixture';

const restWorld = new Map<string, PosedTransform>([
  ['bone', worldPoseFromTrs([0, 0, 0], IDENTITY, [1, 1, 1])],
]);

// 1. Rotate a 4x1x1 box 90 degrees about Z and translate it: the derived bounds follow the pose.
{
  const posedWorld = new Map<string, PosedTransform>([
    ['bone', worldPoseFromTrs([10, 0, 0], QUARTER_TURN_Z, [1, 1, 1])],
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
    ['bone', worldPoseFromTrs([0, 0, 0], IDENTITY, [2, 1, 1])],
  ]);
  const posed = transformObb(box('arm', 'bone', [0, 0, 0], [4, 1, 1]), restWorld, posedWorld);
  assertVecClose(posed.aabbMin, [0, 0, 0], 'scaled aabbMin');
  assertVecClose(posed.aabbMax, [8, 1, 1], 'scaled aabbMax');
  assert.ok(Math.abs(posed.volume - 8) < EPS, `scaled volume ${posed.volume}`);
}

// 3. Contact tests on posed boxes use the posed bounds, not the rest-pose bounds.
{
  const posedWorld = new Map<string, PosedTransform>([
    ['bone', worldPoseFromTrs([10, 0, 0], QUARTER_TURN_Z, [1, 1, 1])],
  ]);
  const posed = transformObb(box('arm', 'bone', [0, 0, 0], [4, 1, 1]), restWorld, posedWorld);
  const nearPosed = box('hand', null, [9, 4, 0], [10, 5, 1]);
  const nearRest = box('rest', null, [4, 0, 0], [5, 1, 1]);
  assert.equal(obbsTouchWithin(posed, nearPosed, 0.05), true);
  assert.equal(obbsTouchWithin(posed, nearRest, 0.05), false);
}

// 3b. Sheared affine boxes (non-uniform parent scale + rotated descendant) use exact volume,
// conservative bounds, and true face normals in SAT penetration and touch queries.
{
  const rest = new Map<string, PosedTransform>([
    ['childA', worldPoseFromTrs([0, 0, 0], IDENTITY, [1, 1, 1])],
    ['childB', worldPoseFromTrs([0, 0, 0], IDENTITY, [1, 1, 1])],
  ]);
  const parentA = worldPoseFromTrs([0, 0, 0], IDENTITY, [3, 1, 1]);
  const parentB = worldPoseFromTrs([7, 0, 0], IDENTITY, [3, 1, 1]);
  const rot45Z = quatFromEulerXyzDeg([0, 0, 45]);
  const posed = new Map<string, PosedTransform>([
    ['childA', composeWorldPose(parentA, [0, 0, 0], rot45Z, [1, 1, 1])],
    ['childB', composeWorldPose(parentB, [0, 0, 0], rot45Z, [1, 1, 1])],
  ]);
  const boxA = transformObb(box('door', 'childA', [-1, -1, -1], [1, 1, 1]), rest, posed);
  const boxB = transformObb(box('cab', 'childB', [-1, -1, -1], [1, 1, 1]), rest, posed);

  // Exact parallelepiped volume = |det(D * R)| * 8 = 3 * 8 = 24 (not 8 * sqrt(5) * sqrt(5) * 1 = 40).
  assert.ok(Math.abs(boxA.volume - 24) < 1e-6, `sheared volume ${boxA.volume} != 24`);

  // Centers separated by 7 along X exceed 2*sqrt(11) (~6.63), but actual X half-span is 3*sqrt(2) (~4.24).
  // Minimum face-normal overlap is (6*sqrt(2) - 7) / sqrt(10) ~= 0.4697.
  const sqrt10 = Math.sqrt(10);
  const expectedDepth = (6 * Math.SQRT2 - 7) / sqrt10;
  const depth = obbPenetrationDepth(boxA, boxB);
  assert.ok(
    Math.abs(depth - expectedDepth) < 1e-6,
    `sheared penetration ${depth} != ${expectedDepth}`,
  );
  assert.equal(obbsTouchWithin(boxA, boxB, 0), true);

  // Separated along a true face normal while AABBs still overlap: must report 0 penetration / not touching.
  const separatedBox = (faceGap: number, zShift = 0) => {
    const faceNormalShift = 2 * (3 / Math.sqrt(5)) + faceGap;
    const parentSep = worldPoseFromTrs(
      [faceNormalShift / sqrt10, (faceNormalShift * 3) / sqrt10, zShift],
      IDENTITY,
      [3, 1, 1],
    );
    const posedSep = new Map<string, PosedTransform>([
      ['childB', composeWorldPose(parentSep, [0, 0, 0], rot45Z, [1, 1, 1])],
    ]);
    return transformObb(box('cab_sep', 'childB', [-1, -1, -1], [1, 1, 1]), rest, posedSep);
  };
  const seamMargin = 0.4;
  for (const gap of [0.1, 0.3, 0.5]) {
    const boxSep = separatedBox(gap);
    if (gap === 0.1) {
      assert.ok(boxA.aabbMax[0] > boxSep.aabbMin[0] && boxA.aabbMax[1] > boxSep.aabbMin[1]);
    }
    assert.ok(
      boxA.aabbMax[0] + seamMargin > boxSep.aabbMin[0] &&
        boxA.aabbMax[1] + seamMargin > boxSep.aabbMin[1],
    );
    assert.equal(obbPenetrationDepth(boxA, boxSep), 0);
    assert.equal(obbsTouchWithin(boxA, boxSep, 0), false);
    assert.equal(obbsTouchWithin(boxA, boxSep, seamMargin), gap < seamMargin, `face gap ${gap}`);
    assert.equal(
      obbsTouchWithin(boxSep, boxA, seamMargin),
      gap < seamMargin,
      `reverse face gap ${gap}`,
    );
  }

  // Diagonal edge clearance combines perpendicular gaps in world units, not
  // independent padding along each SAT axis.
  for (const gap of [0.2, 0.3]) {
    const diagonal = separatedBox(gap, 2 + gap);
    assert.equal(
      obbsTouchWithin(boxA, diagonal, seamMargin),
      Math.SQRT2 * gap < seamMargin,
      `diagonal gap ${Math.SQRT2 * gap}`,
    );
  }
}

console.log('posed OBB bounds ok');

import assert from 'node:assert/strict';
import { evaluateCurve, prepareVec3Curve } from '../../src/animation/curves';
import {
  IDENTITY_QUAT,
  composeJointQuat,
  conjugateQuat,
  prepareQuatCurve,
  mulQuat,
  quatAngleDeg,
  quatFromEulerXyzDeg,
  quatFromMat4,
  quatFromRotVec,
  quatToRotVec,
  rotateVec3ByQuat,
  slerpQuat,
} from '../../src/animation/quat';
import type { BakedChannel, ClipSpec, CurveSpec, Quat } from '../../src/animation/contract';
import type { Vec3 } from '../../src/model/identity';
import type { TransformChannel } from '../../src/model';
import { scale3, sub3 } from '../../src/math/vec3';
import { prepareLayerEvaluator, evaluateLayerStack } from '../../src/animation/layers';
import {
  prepareBakedQuatChannel,
  sampleComposedQuaternionChannel,
} from '../../src/animation/numericChannel';

import {
  evaluateBreath,
  evaluateFlap,
  evaluatePeriodicSimplex,
} from '../../src/animation/waveforms';

// 1. Fritsch-Carlson monotone cubic: zero hold-overshoot
const holdKeys = [
  { time: 0, value: [0, 0, 0] as Vec3, curve: { kind: 'smooth' as const } },
  { time: 0.25, value: [10, 0, 0] as Vec3, curve: { kind: 'smooth' as const } },
  { time: 0.75, value: [10, 0, 0] as Vec3, curve: { kind: 'smooth' as const } },
  { time: 1.0, value: [0, 0, 0] as Vec3, curve: { kind: 'smooth' as const } },
];
const sampleHold = prepareVec3Curve(holdKeys, [0, 0, 0], false);
for (let i = 0; i <= 100; i += 1) {
  const t = i / 100;
  const v = sampleHold(t)[0];
  assert.ok(v >= -1e-9 && v <= 10 + 1e-9, `hold overshoot at t=${t}: ${v}`);
  if (t >= 0.25 && t <= 0.75) {
    assert.ok(Math.abs(v - 10) <= 1e-9, `flat hold drifted at t=${t}: ${v}`);
  }
}

// 2. Cyclic C1 loop velocity continuity <= 1e-4
const loopKeys = [
  { time: 0, value: [0, 0, 0] as Vec3, curve: { kind: 'smooth' as const } },
  { time: 0.25, value: [12, 0, 0] as Vec3, curve: { kind: 'smooth' as const } },
  { time: 0.5, value: [0, 0, 0] as Vec3, curve: { kind: 'smooth' as const } },
  { time: 0.75, value: [-12, 0, 0] as Vec3, curve: { kind: 'smooth' as const } },
  { time: 1.0, value: [0, 0, 0] as Vec3, curve: { kind: 'smooth' as const } },
];
const dt = 1e-5;
const sampleLoop = prepareVec3Curve(loopKeys, [0, 0, 0], true, 1);
const vStart = (sampleLoop(dt)[0] - sampleLoop(0)[0]) / dt;
const vEnd = (sampleLoop(1)[0] - sampleLoop(1 - dt)[0]) / dt;
assert.ok(Math.abs(vStart - vEnd) <= 1e-4, `loop velocity discontinuity: ${vStart} vs ${vEnd}`);

// 3. All CurveKind behaviors
assert.equal(evaluateCurve({ kind: 'linear' }, 0.35), 0.35);
assert.equal(evaluateCurve({ kind: 'step' }, 0.99), 0);
assert.equal(evaluateCurve({ kind: 'step' }, 1), 1);
assert.ok(evaluateCurve({ kind: 'ease_in' }, 0.5) < 0.25);
assert.ok(evaluateCurve({ kind: 'ease_out' }, 0.5) > 0.75);
assert.ok(Math.abs(evaluateCurve({ kind: 'ease_in_out' }, 0.5) - 0.5) < 1e-9);
assert.ok(evaluateCurve({ kind: 'snap' }, 0.3) > 0.8);
assert.ok(evaluateCurve({ kind: 'cubic', params: [0.42, 0, 0.58, 1] }, 0.5) - 0.5 < 1e-4);
assert.ok(
  evaluateCurve({ kind: 'anticipate', params: [0.4] }, 0.25) < 0,
  'anticipate must dip negative',
);
assert.ok(evaluateCurve({ kind: 'overshoot', params: [0.35] }, 0.7) > 1, 'overshoot must exceed 1');
assert.ok(
  evaluateCurve({ kind: 'bounce' }, 1) === 1 && evaluateCurve({ kind: 'bounce' }, 0.5) > 0.5,
);
assert.ok(
  evaluateCurve({ kind: 'elastic' }, 0) === 0 && evaluateCurve({ kind: 'elastic' }, 1) === 1,
);

// 4. Quaternion SLERP & Monotone Lie-Algebra Hermite: no gimbal flip at +-90deg, 360deg, or biped_sprint
const q0 = quatFromEulerXyzDeg([0, 0, 0]);
const q90 = quatFromEulerXyzDeg([90, 0, 0]);
const q180 = quatFromEulerXyzDeg([180, 0, 0]);
const q270 = quatFromEulerXyzDeg([270, 0, 0]);
const qMid = slerpQuat(q0, q90, 0.5);
assert.ok(Math.abs(quatAngleDeg(q0, qMid) - 45) < 1e-4);
assert.ok(Math.abs(quatAngleDeg(qMid, q90) - 45) < 1e-4);

// Full 360-degree pitch flip via Hermite: test smooth monotonic forward motion of +Y vector
const flipKeys = [
  { time: 0, quat: q0, curve: { kind: 'smooth' } as const },
  { time: 0.25, quat: q90, curve: { kind: 'smooth' } as const },
  { time: 0.5, quat: q180, curve: { kind: 'smooth' } as const },
  { time: 0.75, quat: q270, curve: { kind: 'smooth' } as const },
  { time: 1.0, quat: q0, curve: { kind: 'smooth' } as const },
];
const sampleFlip = prepareQuatCurve(flipKeys, true, 1);
let prevQ = sampleFlip(0);
for (let i = 1; i <= 40; i += 1) {
  const q = sampleFlip(i / 40);
  const stepDeg = quatAngleDeg(prevQ, q);
  assert.ok(stepDeg > 7 && stepDeg < 12, `gimbal flip or stall at step ${i}: ${stepDeg} deg`);
  prevQ = q;
}
const sq = prepareQuatCurve(flipKeys.slice(0, 2))(0.125);
assert.ok(
  Math.abs(rotateVec3ByQuat([0, 1, 0], sq)[0]) < 1e-5,
  'pitch rotation must stay in YZ plane',
);

// Regression: biped_sprint left_arm (-48,0,-16) -> (+48,0,-16) -> (-48,0,-16) has zero >5deg/frame jumps
// and strictly monotonic peak reversals.
const sprintStart = quatFromEulerXyzDeg([-48, 0, -16]);
const sprintPeak = quatFromEulerXyzDeg([48, 0, -16]);
const sprintKeys = [
  { time: 0, quat: sprintStart, curve: { kind: 'smooth' } as const },
  { time: 0.28, quat: sprintPeak, curve: { kind: 'smooth' } as const },
  { time: 0.56, quat: sprintStart, curve: { kind: 'smooth' } as const },
];
const sprintSteps = 68;
const sampleSprint = prepareQuatCurve(sprintKeys, true, 0.56);
let prevSprintQ = sampleSprint(0);
let prevDistToStart = 0;
for (let i = 1; i <= sprintSteps; i += 1) {
  const t = (i / sprintSteps) * 0.56;
  const q = sampleSprint(t);
  const stepDeg = quatAngleDeg(prevSprintQ, q);
  assert.ok(
    stepDeg <= 5.0,
    `biped_sprint single-frame jump too large at step ${i}: ${stepDeg} deg`,
  );
  const distToStart = quatAngleDeg(sprintStart, q);
  if (t <= 0.28) {
    assert.ok(
      distToStart >= prevDistToStart - 1e-4,
      `non-monotonic ascent before peak at t=${t}: ${distToStart} < ${prevDistToStart}`,
    );
  } else {
    assert.ok(
      distToStart <= prevDistToStart + 1e-4,
      `non-monotonic descent after peak at t=${t}: ${distToStart} > ${prevDistToStart}`,
    );
  }
  prevDistToStart = distToStart;
  prevSprintQ = q;
}

// Nonuniform segment times: compare signed body angular velocities, not unsigned angles.
const smooth: CurveSpec = { kind: 'smooth' };
const h = 1e-5;
const degrees = Math.PI / 180;
const rotationKey = (time: number, angle: number) => ({
  time,
  quat: quatFromEulerXyzDeg([angle, 0, 0]),
  curve: smooth,
});
const bodyVelocity = (at: Quat, side: Quat, offset: number): Vec3 =>
  scale3(quatToRotVec(mulQuat(conjugateQuat(at), side)), 1 / offset);
const assertVelocity = (actual: Vec3, expected: Vec3, label: string): void => {
  assert.ok(Math.hypot(...sub3(actual, expected)) < 5e-4, `${label}: ${actual} vs ${expected}`);
};
const assertContinuousVelocity = (
  sample: (time: number) => Quat,
  time: number,
  expected: Vec3,
): void => {
  const q = sample(time);
  assertVelocity(bodyVelocity(q, sample(time - h), -h), expected, `left at ${time}`);
  assertVelocity(bodyVelocity(q, sample(time + h), h), expected, `right at ${time}`);
};

// The regression had a 4x speed jump at the interior key; deliberately give unsorted input.
const unevenKeys = [rotationKey(1.25, 50), rotationKey(0, 0), rotationKey(0.25, 20)];
const sampleUneven = prepareQuatCurve(unevenKeys);
assertContinuousVelocity(sampleUneven, 0.25, [55 * degrees, 0, 0]);
assert.ok(quatAngleDeg(sampleUneven(-1), q0) < 1e-5);
assert.ok(quatAngleDeg(sampleUneven(2), unevenKeys[0]!.quat) < 1e-5);
let prevUneven = 0;
for (let i = 0; i <= 200; i += 1) {
  const angle = quatToRotVec(sampleUneven((i * 1.25) / 200))[0] / degrees;
  assert.ok(angle >= prevUneven - 1e-6 && angle <= 50 + 1e-6, `uneven overshoot at ${i}`);
  prevUneven = angle;
}

// Closed full turn, unequal first/last intervals: wrap uses both physical secants.
const unevenLoop = prepareQuatCurve(
  [
    rotationKey(0, 0),
    rotationKey(0.2, 90),
    rotationKey(0.6, 180),
    rotationKey(1.2, 270),
    rotationKey(2, 360),
  ],
  true,
  2,
);
const seamVelocity: Vec3 = [0.5 * (90 / 0.8 + 90 / 0.2) * degrees, 0, 0];
assertContinuousVelocity(unevenLoop, 0, seamVelocity);
assertContinuousVelocity(unevenLoop, 2, seamVelocity);
assertContinuousVelocity(unevenLoop, 4, seamVelocity);
assert.ok(quatAngleDeg(unevenLoop(0), unevenLoop(2)) < 1e-5);

// Noncommuting segments need the inverse exponential differential at the end
// of the first segment, not merely a duration rescale or a basis rotation.
const inDelta: Vec3 = [0.35, 0.12, 0.22];
const outDelta: Vec3 = [0.15, 0.65, 0.35];
const multiKey = quatFromRotVec(inDelta);
const multiAxis = prepareQuatCurve([
  { time: 0, quat: q0, curve: smooth },
  { time: 0.3, quat: multiKey, curve: smooth },
  { time: 1.2, quat: mulQuat(multiKey, quatFromRotVec(outDelta)), curve: smooth },
]);
const multiVelocity: Vec3 = [
  (3 * outDelta[0]) / 0.9,
  0.5 * (inDelta[1] / 0.3 + outDelta[1] / 0.9),
  0.5 * (inDelta[2] / 0.3 + outDelta[2] / 0.9),
];
// First component is clamped to three times the smaller physical secant.
assertContinuousVelocity(multiAxis, 0.3, multiVelocity);

// Non-collinear loop seam: incoming and outgoing secants agree in body space
// at the repeated opening orientation even when their axes differ.
const lastDelta: Vec3 = [0.45, 0.25, 0.1];
const multiLoop = prepareQuatCurve(
  [
    { time: 0, quat: q0, curve: smooth },
    { time: 0.3, quat: multiKey, curve: smooth },
    { time: 0.8, quat: quatFromRotVec(scale3(lastDelta, -1)), curve: smooth },
    { time: 1.3, quat: q0, curve: smooth },
  ],
  true,
  1.3,
);
const multiSeam: Vec3 = [
  0.5 * (lastDelta[0] / 0.5 + inDelta[0] / 0.3),
  0.5 * (lastDelta[1] / 0.5 + inDelta[1] / 0.3),
  0.5 * (lastDelta[2] / 0.5 + inDelta[2] / 0.3),
];
assertContinuousVelocity(multiLoop, 0, multiSeam);
assertContinuousVelocity(multiLoop, 1.3, multiSeam);

// When a closed curve has a gap at its edges, the authored hold spans the
// wrap interval. Its neighboring smooth segments must decelerate to zero.
const gapLoop = prepareQuatCurve(
  [rotationKey(0.1, 0), rotationKey(0.4, 30), rotationKey(0.7, -10), rotationKey(1.5, 0)],
  true,
  2,
);
assertContinuousVelocity(gapLoop, 0, [0, 0, 0]);
assertContinuousVelocity(gapLoop, 0.1, [0, 0, 0]);
assertContinuousVelocity(gapLoop, 1.5, [0, 0, 0]);

// A zero-duration interval, a flat hold and step boundaries stay finite and exact.
const held = prepareQuatCurve([
  rotationKey(0, 0),
  rotationKey(0.2, 20),
  rotationKey(0.9, 20),
  rotationKey(0.9, 20),
  rotationKey(1.2, 0),
]);
for (const time of [0.2, 0.3, 0.89, 0.9]) {
  assert.ok(quatAngleDeg(held(time), quatFromEulerXyzDeg([20, 0, 0])) < 1e-5);
}
const step = prepareQuatCurve([
  { ...rotationKey(0, 0), curve: { kind: 'step' } },
  rotationKey(0.25, 20),
  rotationKey(1.25, 50),
]);
assert.ok(quatAngleDeg(step(0.25 - h), q0) < 1e-5);
assert.ok(quatAngleDeg(step(0.25), unevenKeys[2]!.quat) < 1e-5);
assert.deepEqual(prepareQuatCurve([])(0.5), IDENTITY_QUAT);
assert.ok(quatAngleDeg(prepareQuatCurve([unevenKeys[2]!])(100), unevenKeys[2]!.quat) < 1e-5);

// Preparation owns all source reads. Authored tracks and pose rotations use the
// same prepared evaluator; immutable lowered catmullrom channels cache by key-list identity.
let trackReads = 0;
let poseReads = 0;
let channelReads = 0;
const inputKeys = [
  { time: 0, angle: 0 },
  { time: 0.25, angle: 20 },
  { time: 1.25, angle: 50 },
];
const clip: ClipSpec = {
  id: 'uneven',
  name: 'Uneven',
  duration: 1.25,
  fps: 120,
  loop: 'once',
  rig: {
    joints: ['track', 'pose'].map((id) => ({
      id,
      parentId: null,
      role: 'root',
      channels: ['rotation'],
      restPosition: [0, 0, 0],
      restRotation: IDENTITY_QUAT,
      restScale: [1, 1, 1],
    })),
  },
  poses: inputKeys.map((k, i) => ({
    id: `p${i}`,
    joints: {
      pose: {
        get rotationDeg(): Vec3 {
          poseReads++;
          return [k.angle, 0, 0];
        },
      },
    },
  })),
  layers: [
    {
      id: 'base',
      mode: 'base',
      tracks: [
        {
          jointId: 'track',
          property: 'rotation',
          keys: inputKeys.map((k) => ({
            time: k.time,
            curve: smooth,
            get value(): Vec3 {
              trackReads++;
              return [k.angle, 0, 0];
            },
          })),
        },
      ],
      poseKeys: inputKeys.map((k, i) => ({ time: k.time, curve: smooth, poseId: `p${i}` })),
    },
  ],
};
const evaluator = prepareLayerEvaluator(clip);
const readsAfterPrepare = [trackReads, poseReads];
assert.ok(readsAfterPrepare.every((reads) => reads > 0));
const channel: TransformChannel = {
  id: 'rotation',
  targetNodeId: 'track',
  property: 'rotation',
  keys: Object.freeze(
    inputKeys.map(
      (k, i) =>
        new Proxy(
          Object.freeze({
            id: `k${i}`,
            timeSeconds: k.time,
            interpolation: 'catmullrom',
            value: Object.freeze([k.angle, 0, 0] as const),
          }),
          {
            get(target, property, receiver) {
              if (property === 'value') channelReads++;
              return Reflect.get(target, property, receiver);
            },
          },
        ),
    ),
  ),
};
assert.ok(sampleComposedQuaternionChannel(channel, 0));
const channelReadsAfterPrepare = channelReads;
assert.ok(channelReadsAfterPrepare > 0);
for (const time of [0.1, 0.25 - h, 0.25, 0.25 + h, 0.7, 1.25, 0.1]) {
  const target = sampleUneven(time);
  const evaluated = evaluateLayerStack(evaluator, time);
  assert.ok(quatAngleDeg(evaluated.track!.rotation, target) < 1e-5);
  assert.ok(quatAngleDeg(evaluated.pose!.rotation, target) < 1e-5);
  assert.ok(quatAngleDeg(sampleComposedQuaternionChannel(channel, time)!, target) < 1e-5);
}
assert.deepEqual([trackReads, poseReads], readsAfterPrepare, 'layer rotation preparation repeated');
assert.equal(channelReads, channelReadsAfterPrepare, 'immutable rotation preparation repeated');

// Freezing the list alone does not seal the mutable keyframe contract.
const mutableChannel: TransformChannel = {
  ...channel,
  keys: Object.freeze([
    { id: 'start', timeSeconds: 0, value: [0, 0, 0], interpolation: 'linear' },
    { id: 'end', timeSeconds: 1, value: [60, 0, 0], interpolation: 'linear' },
  ]),
};
const [mutableStart, mutableEnd] = mutableChannel.keys;
const assertChannelAngle = (source: TransformChannel, time: number, angle: number) =>
  assert.ok(
    quatAngleDeg(
      sampleComposedQuaternionChannel(source, time)!,
      quatFromEulerXyzDeg([angle, 0, 0]),
    ) < 1e-5,
  );
assertChannelAngle(mutableChannel, 0.5, 30);
mutableEnd!.value = [120, 0, 0];
assertChannelAngle(mutableChannel, 0.5, 60);
mutableEnd!.quaternion = quatFromEulerXyzDeg([80, 0, 0]);
assertChannelAngle(mutableChannel, 0.5, 40);
mutableEnd!.timeSeconds = 2;
assertChannelAngle(mutableChannel, 0.5, 20);
mutableStart!.interpolation = 'step';
assertChannelAngle(mutableChannel, 0.5, 0);
delete mutableEnd!.quaternion;
mutableEnd!.value = [{ kind: 'molang', source: 'query.foo' }, 0, 0];
assert.equal(sampleComposedQuaternionChannel(mutableChannel, 2), null);
mutableEnd!.value = [40, 0, 0];
assertChannelAngle(mutableChannel, 2, 40);

// Frozen key records still cannot cache mutable tuples or accessors.
const frozenKeyChannel = (key: TransformChannel['keys'][number]): TransformChannel => ({
  ...channel,
  keys: Object.freeze([Object.freeze(key)]),
});
const mutableValue: [number, number, number] = [10, 0, 0];
const tupleChannel = frozenKeyChannel({ ...channel.keys[0]!, value: mutableValue });
assertChannelAngle(tupleChannel, 0, 10);
mutableValue[0] = 20;
assertChannelAngle(tupleChannel, 0, 20);
let getterAngle = 30;
const getterChannel = frozenKeyChannel({
  ...channel.keys[0]!,
  get value(): Vec3 {
    return Object.freeze([getterAngle, 0, 0] as const);
  },
});
assertChannelAngle(getterChannel, 0, 30);
getterAngle = 40;
assertChannelAngle(getterChannel, 0, 40);

const bakedValue: [number, number, number, number] = [0, 0, 0, 1];
const quaternionChannel = frozenKeyChannel({ ...channel.keys[0]!, quaternion: bakedValue });
const bakedChannel: BakedChannel = {
  jointId: 'track',
  property: 'rotation',
  keys: Object.freeze([Object.freeze({ time: 0, value: bakedValue, interpolation: 'linear' })]),
};
assertChannelAngle(quaternionChannel, 0, 0);
assert.ok(quatAngleDeg(prepareBakedQuatChannel(bakedChannel)(0), IDENTITY_QUAT) < 1e-5);
bakedValue[0] = 1;
bakedValue[3] = 0;
assertChannelAngle(quaternionChannel, 0, 180);
assert.ok(quatAngleDeg(prepareBakedQuatChannel(bakedChannel)(0), [1, 0, 0, 0]) < 1e-5);

// Rest + base + override + additive composition
const qRest = quatFromEulerXyzDeg([10, 0, 0]);
const qBase = quatFromEulerXyzDeg([20, 0, 0]);
const qOver = quatFromEulerXyzDeg([50, 0, 0]);
const qAdd = quatFromEulerXyzDeg([0, 15, 0]);
const composed = composeJointQuat(qRest, qBase, qOver, 0.5, qAdd);
const expected = mulQuat(mulQuat(qRest, slerpQuat(qBase, qOver, 0.5)), qAdd);
assert.ok(quatAngleDeg(composed, expected) < 1e-6);
assert.ok(quatAngleDeg(composeJointQuat(IDENTITY_QUAT, qBase), qBase) < 1e-6);

// 5. Periodic 2D-torus wave & breath/flap closure
const period = 1.6;
const w0 = evaluatePeriodicSimplex(0, period, 2.5, 4, 7);
const wEnd = evaluatePeriodicSimplex(period, period, 2.5, 4, 7);
assert.ok(Math.abs(w0 - wEnd) <= 1e-9, `torus wave did not close: ${w0} vs ${wEnd}`);
const wDt = 1e-5;
const dw0 =
  (evaluatePeriodicSimplex(wDt, period, 2.5, 4, 7) -
    evaluatePeriodicSimplex(-wDt, period, 2.5, 4, 7)) /
  (2 * wDt);
const dwEnd =
  (evaluatePeriodicSimplex(period + wDt, period, 2.5, 4, 7) -
    evaluatePeriodicSimplex(period - wDt, period, 2.5, 4, 7)) /
  (2 * wDt);
assert.ok(Math.abs(dw0 - dwEnd) <= 1e-6, `torus wave velocity mismatch: ${dw0} vs ${dwEnd}`);

const inhalePeak = evaluateBreath(0.42 * 2, 2, 0.42);
assert.ok(Math.abs(inhalePeak - 1) < 1e-6);
assert.ok(Math.abs(evaluateBreath(0, 2, 0.42)) < 1e-6);
const flapDown = evaluateFlap(0.19, 1, 0.38, 1.5);
const flapEnd = evaluateFlap(1, 1, 0.38, 1.5);
const flapStart = evaluateFlap(0, 1, 0.38, 1.5);
assert.ok(Math.abs(flapEnd.wing - flapStart.wing) < 1e-6);
assert.ok(flapDown.comLift > 0, 'downstroke must produce positive CoM lift');

// 6. quatFromMat4: exact rotations + finite unit fallback on 180deg, reflection, zero-scale, and NaN
{
  const qId = quatFromMat4([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, -3, 2, 1]);
  assert.ok(quatAngleDeg(qId, IDENTITY_QUAT) < 1e-6);

  const qZ180 = quatFromMat4([-1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  assert.ok(qZ180.every(Number.isFinite));
  assert.ok(Math.abs(Math.hypot(...qZ180) - 1) < 1e-6);

  const qZeroScale = quatFromMat4([0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1]);
  assert.deepEqual(qZeroScale, IDENTITY_QUAT);

  const qNaN = quatFromMat4([Number.NaN, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  assert.deepEqual(qNaN, IDENTITY_QUAT);

  const qReflect = quatFromMat4([-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  assert.ok(qReflect.every(Number.isFinite));
  assert.ok(Math.abs(Math.hypot(...qReflect) - 1) < 1e-6);
}

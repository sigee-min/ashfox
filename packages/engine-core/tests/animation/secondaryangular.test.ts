import assert from 'node:assert/strict';
import { bakeClip } from '../../src/animation/bake';
import type {
  BakedChannel,
  BakedKey,
  ClipSpec,
  JointLimits,
  Quat,
  SecondarySpec,
  TransformKeyframe,
} from '../../src/animation/contract';
import { prepareBakedQuatChannel } from '../../src/animation/numericChannel';
import {
  IDENTITY_QUAT,
  mulQuat,
  quatAngleDeg,
  quatFromAxisAngle,
  quatFromEulerXyzDeg,
  quatToRotVec,
} from '../../src/animation/quat';
import { solveSecondaryChain, SPRING_SUBSTEP_HZ } from '../../src/animation/spring';
import type { Vec3 } from '../../src/model/identity';

type ParentSample = Parameters<typeof solveSecondaryChain>[0]['parentSamples'][number];

const spec: SecondarySpec = {
  id: 'secondary',
  targetKind: 'joint',
  targetId: 'child',
  stiffness: 20,
  damping: 0.8,
  gravity: 0,
};

const zero: Vec3 = [0, 0, 0];
const angleTolerance = 1e-4;
const yaw = (angle: number): Quat => quatFromEulerXyzDeg([0, angle, 0]);
const negate = (q: Quat): Quat => [-q[0], -q[1], -q[2], -q[3]];

const parentSamples = (
  duration: number,
  rotation: (time: number, index: number) => Quat,
  position: (time: number) => Vec3 = () => zero,
): readonly ParentSample[] => {
  const steps = Math.round(duration * SPRING_SUBSTEP_HZ);
  return Array.from({ length: steps + 1 }, (_, index) => {
    const time = (index * duration) / steps;
    return { time, worldPos: position(time), worldQuat: rotation(time, index) };
  });
};

const solve = (
  samples: readonly ParentSample[],
  loop = false,
  limits?: JointLimits,
  gravity = 0,
): BakedChannel =>
  solveSecondaryChain({
    spec: { ...spec, gravity },
    joints: [
      {
        jointId: 'child',
        restRotation: IDENTITY_QUAT,
        limits,
        targetLocalQuats: samples.map(() => IDENTITY_QUAT),
      },
    ],
    parentSamples: samples,
    duration: samples.at(-1)!.time,
    loop,
  })[0]!;

const rotationOf = (key: BakedKey): Quat => {
  assert.ok(key.value.length === 4);
  return key.value;
};

const assertNear = (a: Quat, b: Quat, label: string): void => {
  const error = quatAngleDeg(a, b);
  assert.ok(error < angleTolerance, `${label}: ${error} degrees`);
};

const assertEquivalent = (a: BakedChannel, b: BakedChannel): void => {
  assert.equal(a.keys.length, b.keys.length);
  for (const [index, key] of a.keys.entries()) {
    const other = b.keys[index]!;
    assert.equal(key.time, other.time);
    assertNear(rotationOf(key), rotationOf(other), `sample ${key.time}`);
  }
};

const peakDeviation = (channel: BakedChannel): number =>
  Math.max(...channel.keys.map((key) => quatAngleDeg(IDENTITY_QUAT, rotationOf(key))));

const assertUnforced = (channel: BakedChannel): void => {
  const peak = peakDeviation(channel);
  assert.ok(peak < angleTolerance, `unexpected secondary kick of ${peak} degrees`);
};

const alternateSigns = (samples: readonly ParentSample[]): readonly ParentSample[] =>
  samples.map((sample, index) => ({
    ...sample,
    worldQuat: index % 2 === 0 ? negate(sample.worldQuat) : sample.worldQuat,
  }));

const assertConstantSpeed = (): void => {
  for (const duration of [1, 0.731]) {
    for (const direction of [-1, 1]) {
      const base = solve(parentSamples(duration, (time) => yaw(direction * 20 * time)));
      const crossing = parentSamples(duration, (time) => yaw(direction * (170 + 20 * time)));
      const shifted = solve(crossing);
      assertUnforced(base);
      assertUnforced(shifted);
      assertEquivalent(base, shifted);
      assertEquivalent(shifted, solve(alternateSigns(crossing)));
      assert.equal(shifted.keys[0]!.time, 0);
      assert.equal(shifted.keys.at(-1)!.time, duration);
    }
  }
};

const assertSampleSpacing = (): void => {
  // Timestamps, not the nominal 120 Hz grid, measure angular velocity.
  const samples = parentSamples(1, (time) => yaw(170 + 20 * time)).map((sample, index) => {
    if (sample.time === 0 || sample.time === 1) return sample;
    const time = sample.time + Math.sin(index) * 0.00075;
    return { ...sample, time, worldQuat: yaw(170 + 20 * time) };
  });
  assertUnforced(solve(samples));
};

// Incoming body rotation is +X; outgoing body rotation is twice as fast
// along +Z. A nontrivial parent orientation must not rotate the local torque.
const assertChangingAxis = (): void => {
  const heading = quatFromEulerXyzDeg([35, 90, 17]);
  const samples = parentSamples(1, (_, index) =>
    mulQuat(
      heading,
      index === 0
        ? quatFromAxisAngle([1, 0, 0], -0.04)
        : quatFromAxisAngle([0, 0, 1], (index - 1) * 0.08),
    ),
  );
  const result = solve(samples);
  assertNear(rotationOf(result.keys[0]!), IDENTITY_QUAT, 'initial pose');
  assertNear(rotationOf(result.keys[1]!), IDENTITY_QUAT, 'no incoming interval at start');
  const [x, y, z] = quatToRotVec(rotationOf(result.keys[2]!));
  assert.ok(x > 1e-4, `expected positive local X response, got ${x}`);
  assert.ok(Math.abs(y) < 1e-9, `stray local Y response ${y}`);
  assert.ok(Math.abs(z / x + 2) < 1e-6, `expected local Z/X = -2, got ${z / x}`);
  const offset = quatFromEulerXyzDeg([47, -20, 96]);
  const shifted = samples.map((sample) => ({
    ...sample,
    worldQuat: mulQuat(offset, sample.worldQuat),
  }));
  assertEquivalent(result, solve(shifted));
  assertEquivalent(result, solve(alternateSigns(shifted)));
};

const assertHalfTurnSign = (): void => {
  // Construct the exact tie (w=0) rather than relying on cos(pi/2) rounding.
  const halfTurn: Quat = [1, 0, 0, 0];
  const samples = parentSamples(1, (_, index) => (index === 0 ? IDENTITY_QUAT : halfTurn));
  const result = solve(samples);
  assert.ok(peakDeviation(result) > 1);
  assertEquivalent(result, solve(alternateSigns(samples)));
};

const assertEndingAndLimits = (): void => {
  const samples = parentSamples(1, (time) => (time === 1 ? yaw(120) : IDENTITY_QUAT));
  const result = solve(samples);
  for (const key of result.keys.slice(0, -1)) {
    assertNear(rotationOf(key), IDENTITY_QUAT, 'before final interval');
  }
  const finalYaw = quatToRotVec(rotationOf(result.keys.at(-1)!))[1];
  assert.ok(finalYaw < -Math.PI / 180, `missed final interval acceleration: ${finalYaw}`);
  const limited = solve(samples, false, { yaw: [-1, 1] });
  assert.ok(peakDeviation(limited) <= 1 + angleTolerance);
  assert.ok(peakDeviation(limited) > 0.5, 'limits must constrain, not erase, the response');
  assertUnforced(solve([samples[0]!, samples.at(-1)!]));
};

const assertLoopSeam = (): void => {
  // A full turn ends at the antipodal quaternion but is smooth on SO(3).
  for (const heading of [0, 170]) {
    const samples = parentSamples(1, (time) => yaw(heading + 360 * time));
    const result = solve(samples, true);
    assertUnforced(result);
    assertEquivalent(result, solve(alternateSigns(samples), true));
  }

  // A nonclosing authored turn has a real wrap acceleration. The terminal
  // instant is not another sample in the periodic angular stencil.
  const samples = parentSamples(1, (time) => yaw(20 * time));
  const result = solve(samples, true);
  const replacedEnd = [...samples.slice(0, -1), { ...samples.at(-1)!, worldQuat: IDENTITY_QUAT }];
  assert.ok(peakDeviation(result) > 0.1, 'expected response to discontinuous wrap');
  assertEquivalent(result, solve(replacedEnd, true));
  assertNear(rotationOf(result.keys[0]!), rotationOf(result.keys.at(-1)!), 'loop closure');
  assert.deepEqual(result, solve(samples, true));
};

const assertOtherForcing = (): void => {
  const translation = solve(
    parentSamples(
      1,
      () => IDENTITY_QUAT,
      (t) => [12 * t * t, 0, 0],
    ),
  );
  const gravity = solve(
    parentSamples(1, () => quatFromEulerXyzDeg([0, 0, 90])),
    false,
    undefined,
    1,
  );
  assert.ok(quatToRotVec(rotationOf(translation.keys.at(-1)!))[2] < -1e-4);
  assert.ok(quatToRotVec(rotationOf(gravity.keys.at(-1)!))[2] < -1e-4);
};

const makeClip = (heading: Quat, keys: readonly TransformKeyframe[], loop: boolean): ClipSpec => ({
  id: 'secondary_angular',
  name: 'secondary_angular',
  duration: 1,
  fps: 30,
  loop: loop ? 'loop' : 'once',
  rig: {
    joints: [
      {
        id: 'parent',
        parentId: null,
        role: 'chest',
        restPosition: zero,
        restRotation: heading,
        restScale: [1, 1, 1],
        channels: ['rotation'],
      },
      {
        id: 'child',
        parentId: 'parent',
        role: 'tail',
        restPosition: [0, -4, 0],
        restRotation: IDENTITY_QUAT,
        restScale: [1, 1, 1],
        channels: ['rotation'],
      },
    ],
  },
  layers: [
    { id: 'base', mode: 'base', tracks: [{ jointId: 'parent', property: 'rotation', keys }] },
  ],
  secondaries: [spec],
});

const bakeChild = (clip: ClipSpec): BakedChannel => {
  const baked = bakeClip(clip);
  assert.equal(JSON.stringify(baked), JSON.stringify(bakeClip(clip)), 'byte-deterministic bake');
  const child = baked.channels.find((channel) => channel.jointId === 'child');
  assert.ok(child);
  assert.equal(child.property, 'rotation');
  assert.equal(child.keys[0]!.time, 0);
  assert.equal(child.keys.at(-1)!.time, clip.duration);
  return child;
};

const assertBakedEquivalent = (a: BakedChannel, b: BakedChannel): void => {
  const sampleA = prepareBakedQuatChannel(a);
  const sampleB = prepareBakedQuatChannel(b);
  for (let i = 0; i <= SPRING_SUBSTEP_HZ; i += 1) {
    const time = i / SPRING_SUBSTEP_HZ;
    assertNear(sampleA(time), sampleB(time), `baked sample ${time}`);
  }
};

const assertBakeIntegration = (): void => {
  const turn: readonly TransformKeyframe[] = [
    { time: 0, value: zero },
    { time: 1, value: [0, 20, 0] },
  ];
  const base = bakeChild(makeClip(IDENTITY_QUAT, turn, false));
  const crossed = bakeChild(makeClip(yaw(170), turn, false));
  assertUnforced(base);
  assertUnforced(crossed);
  assertBakedEquivalent(base, crossed);

  const fullTurn = Array.from({ length: 5 }, (_, i): TransformKeyframe => ({
    time: i / 4,
    value: [0, 90 * i, 0],
  }));
  const looped = bakeChild(makeClip(yaw(170), fullTurn, true));
  assertUnforced(looped);
  assertNear(rotationOf(looped.keys[0]!), rotationOf(looped.keys.at(-1)!), 'baked seam');

  const changingAxis: readonly TransformKeyframe[] = [
    { time: 0, value: zero },
    { time: 0.25, value: [50, 0, 0] },
    { time: 0.5, value: [50, 0, 70] },
    { time: 1, value: [0, 60, 0] },
  ];
  const moving = bakeChild(makeClip(IDENTITY_QUAT, changingAxis, false));
  const heading = quatFromEulerXyzDeg([30, 170, 45]);
  assert.ok(peakDeviation(moving) > 0.1, 'expected genuine angular response in the bake');
  assertBakedEquivalent(moving, bakeChild(makeClip(heading, changingAxis, false)));
  assertBakedEquivalent(moving, bakeChild(makeClip(negate(heading), changingAxis, false)));
};

assertConstantSpeed();
assertSampleSpacing();
assertChangingAxis();
assertHalfTurnSign();
assertEndingAndLimits();
assertLoopSeam();
assertOtherForcing();
assertBakeIntegration();

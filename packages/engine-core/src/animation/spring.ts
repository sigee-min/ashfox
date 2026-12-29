import { add3, cross3, scale3, sub3 } from '../math/vec3';
import type { BakedChannel, BakedKey, JointLimits, Quat, SecondarySpec } from './contract';
import type { Vec3 } from '../model/identity';
import { rotateVec3ByQuat } from '../model/transform';
import { IDENTITY_QUAT, conjugateQuat, mulQuat, quatFromRotVec, quatToRotVec } from './quat';

export const SPRING_SUBSTEP_HZ = 120;
const STEP_DT = 1 / SPRING_SUBSTEP_HZ;
const DEG_TO_RAD = Math.PI / 180;

interface SecondaryParentSample {
  readonly time: number;
  readonly worldPos: Vec3;
  readonly worldQuat: Quat;
}

export interface SecondaryJointInput {
  readonly jointId: string;
  readonly restRotation: Quat;
  readonly limits?: JointLimits;
  readonly targetLocalQuats: readonly Quat[];
}

interface SecondarySolveInput {
  readonly spec: SecondarySpec;
  readonly joints: readonly SecondaryJointInput[];
  readonly parentSamples: readonly SecondaryParentSample[];
  readonly duration: number;
  readonly loop: boolean;
}

const softClampAxis = (val: number, pair: readonly [number, number] | undefined): number => {
  if (!pair) return val;
  const minRad = pair[0] * DEG_TO_RAD;
  const maxRad = pair[1] * DEG_TO_RAD;
  const margin = Math.min(0.15, 0.2 * Math.max(1e-4, maxRad - minRad));
  if (val < minRad + margin)
    return minRad + margin * (1 - Math.tanh((minRad + margin - val) / margin));
  if (val > maxRad - margin)
    return maxRad - margin * (1 - Math.tanh((val - (maxRad - margin)) / margin));
  return val;
};

const relativeAngularVelocity = (from: Quat, to: Quat, elapsed: number): Vec3 => {
  const delta = mulQuat(conjugateQuat(from), to);
  // At an exact half-turn either arc is equally short; break the tie deterministically.
  const aligned: Quat =
    delta[3] === 0 && (delta.find((c) => c !== 0) ?? 0) < 0
      ? [-delta[0], -delta[1], -delta[2], -delta[3]]
      : delta;
  return scale3(quatToRotVec(aligned), 1 / elapsed);
};

const computeParentForcing = (
  samples: readonly SecondaryParentSample[],
  idx: number,
  duration: number,
  loop: boolean,
): { readonly linearAcc: Vec3; readonly localAngularAcc: Vec3; readonly parentQuat: Quat } => {
  const n = samples.length;
  if (n < 3) {
    return {
      linearAcc: [0, 0, 0],
      localAngularAcc: [0, 0, 0],
      parentQuat: samples[0]?.worldQuat ?? IDENTITY_QUAT,
    };
  }
  const p0 = samples[loop ? (idx - 1 + n) % n : Math.max(0, idx - 1)]!;
  const p1 = samples[idx]!;
  const p2 = samples[loop ? (idx + 1) % n : Math.min(n - 1, idx + 1)]!;
  const linearAcc = scale3(
    add3(sub3(p2.worldPos, scale3(p1.worldPos, 2)), p0.worldPos),
    1 / (STEP_DT * STEP_DT),
  );
  const count = loop && samples.at(-1)?.time === duration ? n - 1 : n;
  let localAngularAcc: Vec3 = [0, 0, 0];
  if (count >= 2 && idx < count && (loop || (idx !== 0 && idx !== count - 1))) {
    const prev = samples[(idx - 1 + count) % count]!;
    const curr = samples[idx]!;
    const next = samples[(idx + 1) % count]!;
    const before = curr.time - prev.time + (idx === 0 ? duration : 0);
    const after = next.time - curr.time + (idx === count - 1 ? duration : 0);
    if (before > 0 && after > 0) {
      localAngularAcc = scale3(
        sub3(
          relativeAngularVelocity(curr.worldQuat, next.worldQuat, after),
          relativeAngularVelocity(prev.worldQuat, curr.worldQuat, before),
        ),
        2 / (before + after),
      );
    }
  }
  return { linearAcc, localAngularAcc, parentQuat: p1.worldQuat };
};

/**
 * Deterministic 120Hz RK4 angular spring-damper solver for secondary chains & joints.
 * Uses 2-cycle pre-roll warm-up + cosine residual fade for exact C1 loop closure.
 */
export const solveSecondaryChain = (input: SecondarySolveInput): readonly BakedChannel[] => {
  const stepsPerCycle = Math.max(2, Math.round(Math.max(0.05, input.duration) * SPRING_SUBSTEP_HZ));
  const dt = input.duration / stepsPerCycle;
  const { spec } = input;
  const lagTargetWn =
    spec.lagSeconds && spec.lagSeconds > 1e-4
      ? (2 * Math.max(0.15, spec.damping)) / spec.lagSeconds
      : Infinity;
  const wn = Math.min(
    280,
    Math.max(1, Math.min(Math.sqrt(Math.max(1, spec.stiffness)) * 2.4, lagTargetWn)),
  );
  const k = wn * wn;
  const damp = 2 * Math.max(0.05, spec.damping) * wn + Math.max(0, spec.drag ?? 0) * 4;
  const gravity = spec.gravity ?? 0;
  const cycles = input.loop ? 3 : 1;
  const totalSteps = stepsPerCycle * cycles;
  const invRests = input.joints.map((j) => conjugateQuat(j.restRotation));
  const states = input.joints.map((j, idx) => ({
    theta: quatToRotVec(mulQuat(invRests[idx]!, j.targetLocalQuats[0] ?? j.restRotation)),
    omega: [0, 0, 0] as Vec3,
  }));
  const recorded: Vec3[][] = input.joints.map(() => []);
  const accel = (th: Vec3, om: Vec3, target: Vec3, ext: Vec3): Vec3 => [
    -k * (th[0] - target[0]) - damp * om[0] + ext[0],
    -k * (th[1] - target[1]) - damp * om[1] + ext[1],
    -k * (th[2] - target[2]) - damp * om[2] + ext[2],
  ];
  const boneAxis: Vec3 = [0, -1, 0];

  for (let step = 0; step < totalSteps; step += 1) {
    const cycleIdx = step % stepsPerCycle;
    const forcing = computeParentForcing(
      input.parentSamples,
      Math.min(input.parentSamples.length - 1, cycleIdx),
      input.duration,
      input.loop,
    );
    const invParent: Quat = conjugateQuat(forcing.parentQuat);
    const localAcc = rotateVec3ByQuat(forcing.linearAcc, invParent);
    const localGrav = rotateVec3ByQuat([0, -9.8 * gravity, 0], invParent);
    let prevDelta: Vec3 = [0, 0, 0];
    for (let j = 0; j < input.joints.length; j += 1) {
      const state = states[j]!;
      if (step >= (cycles - 1) * stepsPerCycle) recorded[j]!.push(state.theta);
      const joint = input.joints[j]!;
      const qTarget =
        joint.targetLocalQuats[Math.min(joint.targetLocalQuats.length - 1, cycleIdx)] ??
        joint.restRotation;
      const targetTheta = quatToRotVec(mulQuat(invRests[j]!, qTarget));
      const gain = 1 + j * 0.25;
      const extTorque = add3(
        add3(
          cross3(boneAxis, scale3(localAcc, -0.025 * gain)),
          cross3(boneAxis, scale3(localGrav, 0.02 * gain)),
        ),
        add3(scale3(forcing.localAngularAcc, -0.06 * gain), scale3(prevDelta, 0.15 * k)),
      );
      const { theta: th, omega: om } = state;
      const a1 = accel(th, om, targetTheta, extTorque);
      const om2 = add3(om, scale3(a1, 0.5 * dt));
      const a2 = accel(add3(th, scale3(om, 0.5 * dt)), om2, targetTheta, extTorque);
      const om3 = add3(om, scale3(a2, 0.5 * dt));
      const a3 = accel(add3(th, scale3(om2, 0.5 * dt)), om3, targetTheta, extTorque);
      const om4 = add3(om, scale3(a3, dt));
      const a4 = accel(add3(th, scale3(om3, dt)), om4, targetTheta, extTorque);
      const nextTheta = add3(
        th,
        scale3(add3(add3(om, scale3(om2, 2)), add3(scale3(om3, 2), om4)), dt / 6),
      );
      const nextOmega = add3(
        om,
        scale3(add3(add3(a1, scale3(a2, 2)), add3(scale3(a3, 2), a4)), dt / 6),
      );
      const lim = joint.limits;
      states[j] = {
        theta: lim
          ? [
              softClampAxis(nextTheta[0], lim.pitch),
              softClampAxis(nextTheta[1], lim.yaw),
              softClampAxis(nextTheta[2], lim.roll),
            ]
          : nextTheta,
        omega: nextOmega,
      };
      prevDelta = sub3(states[j]!.theta, targetTheta);
    }
  }

  return input.joints.map((joint, j) => {
    const raw = recorded[j]!;
    raw.push(states[j]!.theta);
    const closed =
      input.loop && raw.length >= 2
        ? (() => {
            const diff = sub3(raw[0]!, raw[raw.length - 1]!);
            return raw.map((val, i) =>
              add3(val, scale3(diff, 0.5 * (1 - Math.cos((Math.PI * i) / (raw.length - 1))))),
            );
          })()
        : raw;
    const keys: BakedKey[] = closed.map((theta, idx) => ({
      time: Number(((idx / stepsPerCycle) * input.duration).toFixed(6)),
      value: mulQuat(joint.restRotation, quatFromRotVec(theta)),
      interpolation: 'linear',
    }));
    return { jointId: joint.jointId, property: 'rotation', keys };
  });
};

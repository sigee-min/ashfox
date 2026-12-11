import { add3, dot3, length3, mul3, normalize3, scale3, sub3 } from '../math/vec3';
import type { ClipSpec, FootLockWindow, IkLimbSpec, Quat, RigJoint } from './contract';
import type { Vec3 } from '../model/identity';
import {
  IDENTITY_QUAT,
  conjugateQuat,
  mulQuat,
  quatBetweenVectors,
  rotateVec3ByQuat,
  slerpQuat,
} from './quat';
import { computeWorldTransforms, type RigJointIndex } from './rigIndex';
import type { LimbConstraint } from './layers';

const EPS = 1e-6;

interface TwoBoneIkInput {
  readonly rootPos: Vec3;
  readonly targetPos: Vec3;
  readonly poleDir: Vec3;
  readonly upperLen: number;
  readonly lowerLen: number;
  readonly restUpperDir?: Vec3;
  readonly restLowerDir?: Vec3;
  readonly softScale?: number;
}

interface TwoBoneIkResult {
  readonly midPos: Vec3;
  readonly endPos: Vec3;
  readonly upperDir: Vec3;
  readonly lowerDir: Vec3;
  readonly upperDeltaQuat: Quat;
  readonly lowerDeltaQuat: Quat;
  readonly softClamped: boolean;
}

const clampCos = (v: number): number => Math.max(-1, Math.min(1, v));

const computeEffectiveReach = (
  dist: number,
  upperLen: number,
  lowerLen: number,
  softScale: number,
): { readonly reach: number; readonly clamped: boolean } => {
  const minReach = Math.abs(upperLen - lowerLen) + 1e-4;
  const maxReach = upperLen + lowerLen - 1e-4;
  const softDist = maxReach * Math.min(0.995, Math.max(0.85, softScale));
  if (dist <= minReach) return { reach: minReach, clamped: true };
  if (dist <= softDist) return { reach: dist, clamped: false };
  const margin = Math.max(1e-4, maxReach - softDist);
  const soft = softDist + margin * (1 - Math.exp(-(dist - softDist) / margin));
  return { reach: Math.min(maxReach, soft), clamped: true };
};

const orthogonalPole = (dir: Vec3, poleDir: Vec3): Vec3 => {
  const proj = dot3(poleDir, dir);
  const perp = sub3(poleDir, scale3(dir, proj));
  if (length3(perp) > 1e-4) return normalize3(perp);
  const fallback: Vec3 = Math.abs(dir[2]) < 0.9 ? [0, 0, -1] : [1, 0, 0];
  const fbPerp = sub3(fallback, scale3(dir, dot3(fallback, dir)));
  return normalize3(fbPerp);
};

/**
 * Deterministic 2-bone analytical Law-of-Cosines IK with pole projection and Soft-IK clamp.
 */
export const solveTwoBoneIk = (input: TwoBoneIkInput): TwoBoneIkResult => {
  const uLen = Math.max(1e-4, input.upperLen);
  const lLen = Math.max(1e-4, input.lowerLen);
  const delta = sub3(input.targetPos, input.rootPos);
  const dist = length3(delta);
  const aimDir =
    dist > EPS ? scale3(delta, 1 / dist) : normalize3(input.restUpperDir ?? [0, -1, 0]);
  const { reach, clamped } = computeEffectiveReach(dist, uLen, lLen, input.softScale ?? 0.97);

  const cosAlpha = clampCos((uLen * uLen + reach * reach - lLen * lLen) / (2 * uLen * reach));
  const sinAlpha = Math.sqrt(Math.max(0, 1 - cosAlpha * cosAlpha));
  const pole = orthogonalPole(aimDir, input.poleDir);

  const midPos = add3(
    input.rootPos,
    add3(scale3(aimDir, uLen * cosAlpha), scale3(pole, uLen * sinAlpha)),
  );
  const endPos = add3(input.rootPos, scale3(aimDir, reach));

  const upperDir = normalize3(sub3(midPos, input.rootPos));
  const lowerDir = normalize3(sub3(endPos, midPos));
  const restUpper = normalize3(input.restUpperDir ?? [0, -1, 0]);
  const restLower = normalize3(input.restLowerDir ?? [0, -1, 0]);
  const upperDeltaQuat = quatBetweenVectors(restUpper, upperDir);
  const lowerDeltaQuat = quatBetweenVectors(restLower, lowerDir);

  return {
    midPos,
    endPos,
    upperDir,
    lowerDir,
    upperDeltaQuat: upperDeltaQuat ?? IDENTITY_QUAT,
    lowerDeltaQuat: lowerDeltaQuat ?? IDENTITY_QUAT,
    softClamped: clamped,
  };
};

interface FootLockSampleInput {
  readonly time: number;
  readonly phase: number;
  readonly hipWorldPos: Vec3;
  readonly desiredFootWorldPos: Vec3;
  /** World-space segment lengths at this sample (parent/accumulated scale applied). */
  readonly upperLen: number;
  readonly lowerLen: number;
}

interface FootLockInput {
  readonly samples: readonly FootLockSampleInput[];
  readonly windows: readonly FootLockWindow[];
  readonly groundY: number;
  readonly poleDir: Vec3;
  readonly restUpperDir?: Vec3;
  readonly restLowerDir?: Vec3;
  readonly blendMargin?: number;
}

interface FootLockFrameResult {
  readonly time: number;
  readonly footWorldPos: Vec3;
  readonly grounded: boolean;
  /** Foot-lock window influence at this frame (0 outside every window). */
  readonly weight: number;
  readonly ik: TwoBoneIkResult;
}

const windowWeight = (phase: number, window: FootLockWindow, margin: number): number => {
  if (phase < window.start || phase > window.end) return 0;
  const span = window.end - window.start;
  if (span <= EPS) return 1;
  const m = Math.min(margin, 0.25 * span);
  if (m <= EPS) return 1;
  if (phase < window.start + m) return (phase - window.start) / m;
  if (phase > window.end - m) return (window.end - phase) / m;
  return 1;
};

const activeWindowWeight = (
  phase: number,
  windows: readonly FootLockWindow[],
  margin: number,
): { readonly windowIndex: number; readonly weight: number } => {
  let bestIdx = -1;
  let bestWeight = 0;
  for (let i = 0; i < windows.length; i += 1) {
    const w = windowWeight(phase, windows[i]!, margin);
    if (w > bestWeight) {
      bestWeight = w;
      bestIdx = i;
    }
  }
  return { windowIndex: bestIdx, weight: bestWeight };
};

/**
 * Pin stance feet to `y = groundY` and plant XZ during `foot_lock` windows, solving 2-bone IK.
 */
export const solveFootLock = (input: FootLockInput): readonly FootLockFrameResult[] => {
  const margin = input.blendMargin ?? 0.04;
  const windowAnchors = new Map<number, Vec3>();
  for (let i = 0; i < input.samples.length; i += 1) {
    const sample = input.samples[i]!;
    const active = activeWindowWeight(sample.phase, input.windows, margin);
    if (active.windowIndex >= 0 && !windowAnchors.has(active.windowIndex)) {
      windowAnchors.set(active.windowIndex, [
        sample.desiredFootWorldPos[0],
        input.groundY,
        sample.desiredFootWorldPos[2],
      ]);
    }
  }

  return input.samples.map((sample) => {
    const active = activeWindowWeight(sample.phase, input.windows, margin);
    const desiredClamped: Vec3 = [
      sample.desiredFootWorldPos[0],
      Math.max(input.groundY, sample.desiredFootWorldPos[1]),
      sample.desiredFootWorldPos[2],
    ];
    let target = desiredClamped;
    if (active.windowIndex >= 0 && active.weight > 0) {
      const anchor = windowAnchors.get(active.windowIndex) ?? desiredClamped;
      const w = active.weight;
      target = [
        desiredClamped[0] + (anchor[0] - desiredClamped[0]) * w,
        desiredClamped[1] + (input.groundY - desiredClamped[1]) * w,
        desiredClamped[2] + (anchor[2] - desiredClamped[2]) * w,
      ];
    }
    const ik = solveTwoBoneIk({
      rootPos: sample.hipWorldPos,
      targetPos: target,
      poleDir: input.poleDir,
      upperLen: sample.upperLen,
      lowerLen: sample.lowerLen,
      restUpperDir: input.restUpperDir,
      restLowerDir: input.restLowerDir,
    });
    return {
      time: sample.time,
      footWorldPos: [ik.endPos[0], Math.max(input.groundY, ik.endPos[1]), ik.endPos[2]],
      grounded: active.weight > 0.5 || target[1] <= input.groundY + 0.05,
      weight: active.weight,
      ik,
    };
  });
};

interface IkSampledFrame {
  readonly time: number;
  readonly pose: Record<
    string,
    { readonly position: Vec3; readonly rotation: Quat; readonly scale: Vec3 }
  >;
}

interface LimbSegment {
  /** World-space segment length. */
  readonly len: number;
  /** Segment direction in the owner joint's rotation frame, with its world scale applied. */
  readonly axis: Vec3;
}

/** Measure one limb segment in the effective world space of the sampled pose. */
const measureLimbSegment = (
  world: ReturnType<typeof computeWorldTransforms>,
  frame: IkSampledFrame,
  owner: RigJoint,
  child: RigJoint,
): LimbSegment => {
  const ownerScale = world.get(owner.id)?.scale ?? owner.restScale;
  const offset = mul3(ownerScale, frame.pose[child.id]?.position ?? child.restPosition);
  const len = length3(offset);
  return { len, axis: normalize3(len > EPS ? offset : child.restPosition) };
};

const buildIkSamples = (
  frames: readonly IkSampledFrame[],
  clip: ClipSpec,
  rigIndex: RigJointIndex,
  geo: ResolvedLimbGeo,
) =>
  frames.map((frame) => {
    const upperJoint = geo.upperJoint;
    const world = computeWorldTransforms(rigIndex, frame.pose);
    const upper = measureLimbSegment(world, frame, upperJoint, geo.lowerJoint);
    const lower = measureLimbSegment(world, frame, geo.lowerJoint, geo.endJoint);
    const hipPos = world.get(upperJoint.id)?.pos ?? [0, upper.len + lower.len, 0];
    const authoredFoot = world.get(geo.endJoint.id)?.pos ?? hipPos;
    const parentWorldQuat = upperJoint.parentId
      ? (world.get(upperJoint.parentId)?.quat ?? IDENTITY_QUAT)
      : IDENTITY_QUAT;
    return {
      time: frame.time,
      phase: clip.duration > EPS ? frame.time / clip.duration : 0,
      hipWorldPos: hipPos,
      desiredFootWorldPos: authoredFoot,
      parentWorldQuat,
      upperLen: upper.len,
      lowerLen: lower.len,
      localUpperAxis: upper.axis,
      localLowerAxis: lower.axis,
    };
  });

type IkSample = ReturnType<typeof buildIkSamples>[number];

const constraintSamples = (
  samples: readonly IkSample[],
  constraint: LimbConstraint,
  groundY: number,
): readonly IkSample[] => {
  if (constraint.kind === 'explicit') return samples;
  const targets = constraint.targets;
  return samples.map((sample) => {
    const phase = Math.max(0, Math.min(1, sample.phase));
    const tIdx = Math.round(phase * (targets.length - 1));
    const { offset } = targets[tIdx]!;
    const hip = sample.hipWorldPos;
    return {
      ...sample,
      desiredFootWorldPos: [hip[0] + offset[0], groundY + offset[1], hip[2] + offset[2]],
    };
  });
};

const writeIkFrame = (
  frame: IkSampledFrame,
  upperJoint: RigJoint,
  lowerJoint: RigJoint,
  parentWorldQuat: Quat,
  upperDir: Vec3,
  lowerDir: Vec3,
  localUpperAxis: Vec3,
  localLowerAxis: Vec3,
): void => {
  const upperRestWorld = mulQuat(parentWorldQuat, upperJoint.restRotation);
  const restUpperDir = rotateVec3ByQuat(localUpperAxis, upperRestWorld);
  const upperWorldQuat = mulQuat(quatBetweenVectors(restUpperDir, upperDir), upperRestWorld);
  const lowerRestWorld = mulQuat(upperWorldQuat, lowerJoint.restRotation);
  const restLowerDir = rotateVec3ByQuat(localLowerAxis, lowerRestWorld);
  const lowerWorldQuat = mulQuat(quatBetweenVectors(restLowerDir, lowerDir), lowerRestWorld);
  frame.pose[upperJoint.id] = {
    ...frame.pose[upperJoint.id]!,
    rotation: mulQuat(conjugateQuat(parentWorldQuat), upperWorldQuat),
  };
  frame.pose[lowerJoint.id] = {
    ...frame.pose[lowerJoint.id]!,
    rotation: mulQuat(conjugateQuat(upperWorldQuat), lowerWorldQuat),
  };
};

/** The limb's end joint: its declared end effector, else the lower joint's only child. */
const resolveEndJoint = (rigIndex: RigJointIndex, limb: IkLimbSpec): RigJoint | undefined => {
  if (limb.endEffectorId) return rigIndex.byId.get(limb.endEffectorId);
  const children = rigIndex.childrenByParent.get(limb.chain[1]);
  return children?.length === 1 ? children[0] : undefined;
};

/** Resolve the limb's joints; segment lengths and axes are measured per sampled pose. */
const resolveLimbJoints = (rigIndex: RigJointIndex, limb: IkLimbSpec) => {
  const upperJoint = rigIndex.byId.get(limb.chain[0]);
  const lowerJoint = rigIndex.byId.get(limb.chain[1]);
  const endJoint = resolveEndJoint(rigIndex, limb);
  if (!upperJoint || !lowerJoint || !endJoint) return null;
  if (length3(lowerJoint.restPosition) <= EPS || length3(endJoint.restPosition) <= EPS) return null;
  return { upperJoint, lowerJoint, endJoint };
};

type ResolvedLimbGeo = NonNullable<ReturnType<typeof resolveLimbJoints>>;

/**
 * Discontinuity dependencies of one limb solve: every joint whose channels feed the solved
 * pose (the upper joint's ancestors plus the limb's own joints) and the joints whose
 * rotations the solve writes. A jump in any input can jump the written rotations.
 */
export const ikLimbDependencies = (
  rigIndex: RigJointIndex,
  limb: IkLimbSpec,
): {
  readonly inputs: readonly string[];
  readonly outputs: readonly string[];
} | null => {
  const geo = resolveLimbJoints(rigIndex, limb);
  if (!geo) return null;
  const inputs = [geo.upperJoint.id, geo.lowerJoint.id, geo.endJoint.id];
  for (
    let parentId = geo.upperJoint.parentId;
    parentId !== null;
    parentId = rigIndex.byId.get(parentId)?.parentId ?? null
  ) {
    inputs.push(parentId);
  }
  return { inputs, outputs: [geo.upperJoint.id, geo.lowerJoint.id] };
};

const blendFrameRotations = (
  frame: IkSampledFrame,
  ids: readonly string[],
  authored: readonly Quat[],
  weight: number,
): void => {
  ids.forEach((id, k) => {
    const solved = frame.pose[id]!.rotation;
    frame.pose[id] = {
      ...frame.pose[id]!,
      rotation: slerpQuat(authored[k]!, solved, weight),
    };
  });
};

const applyConstraint = (
  frames: readonly IkSampledFrame[],
  authoredSamples: readonly IkSample[],
  geo: ResolvedLimbGeo,
  limb: IkLimbSpec,
  constraint: LimbConstraint,
): void => {
  const groundY = limb.ground ?? 0;
  const samples = constraintSamples(authoredSamples, constraint, groundY);
  const solved = solveFootLock({
    samples,
    windows: constraint.windows,
    groundY,
    poleDir: limb.pole,
  });
  const ids = [geo.upperJoint.id, geo.lowerJoint.id];
  for (let i = 0; i < frames.length; i += 1) {
    const frame = frames[i]!;
    const sinks = samples[i]!.desiredFootWorldPos[1] < groundY - EPS;
    const weight =
      constraint.kind === 'gait' ? constraint.weight : Math.max(solved[i]!.weight, sinks ? 1 : 0);
    if (weight === 0) continue;
    const authored = ids.map((id) => frame.pose[id]!.rotation);
    writeIkFrame(
      frame,
      geo.upperJoint,
      geo.lowerJoint,
      samples[i]!.parentWorldQuat,
      solved[i]!.ik.upperDir,
      solved[i]!.ik.lowerDir,
      samples[i]!.localUpperAxis,
      samples[i]!.localLowerAxis,
    );
    blendFrameRotations(frame, ids, authored, weight);
  }
};

/** Solve each prepared constraint against the same authored FK samples. Each gait owns its
 * contact anchors; successive weighted rotation blends compose in prepared stack order.
 * Explicit constraints influence only foot-lock windows or authored ground penetration.
 */
export const applyIkLimbPass = (
  frames: IkSampledFrame[],
  clip: ClipSpec,
  limb: IkLimbSpec,
  constraints: readonly LimbConstraint[],
  rigIndex: RigJointIndex,
): void => {
  if (constraints.length === 0) return;
  const geo = resolveLimbJoints(rigIndex, limb);
  if (!geo) return;
  const samples = buildIkSamples(frames, clip, rigIndex, geo);
  for (const constraint of constraints) applyConstraint(frames, samples, geo, limb, constraint);
};

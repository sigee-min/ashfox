import { add3, cross3, dot3, length3, mul3, normalize3, scale3, sub3 } from '../math/vec3';
import type { Vec3 } from '../model/identity';
import type { ClipSpec, IkLimbSpec, Quat } from './contract';
import type { LimbConstraint } from './layers';
import {
  orthogonalPole,
  solveEllipsoidReachExtremum,
  solveLowerDirectionForReach,
} from './ellipsoidReach';
import {
  conjugateQuat,
  mulQuat,
  quatBetweenVectors,
  quatFromAxisAngle,
  rotateVec3ByQuat,
  slerpQuat,
} from './quat';
import { computeWorldTransforms, type RigJointIndex } from './rigIndex';
import { IDENTITY_WORLD, invertMat3, mulMat3Vec3, type WorldPose } from './worldPose';
import { EPS, solveTwoBoneIk, resolveFootLockTargets } from './footLock';

interface IkSampledFrame {
  readonly time: number;
  readonly pose: Record<
    string,
    { readonly position: Vec3; readonly rotation: Quat; readonly scale: Vec3 }
  >;
}

interface IkSample {
  readonly time: number;
  readonly phase: number;
  readonly hipWorldPos: Vec3;
  readonly desiredFootWorldPos: Vec3;
  readonly parentPose: WorldPose;
  readonly upperScale: Vec3;
  readonly lowerLocalPos: Vec3;
  readonly lowerScale: Vec3;
  readonly endLocalPos: Vec3;
}

const buildIkSamples = (
  frames: readonly IkSampledFrame[],
  clip: ClipSpec,
  rigIndex: RigJointIndex,
  geo: ResolvedLimbGeo,
): readonly IkSample[] =>
  frames.map((frame) => {
    const upperJoint = geo.upperJoint;
    const world = computeWorldTransforms(rigIndex, frame.pose);
    const parentPose = upperJoint.parentId
      ? (world.get(upperJoint.parentId) ?? IDENTITY_WORLD)
      : IDENTITY_WORLD;
    const hipWorldPos = world.get(upperJoint.id)?.pos ?? [0, 0, 0];
    return {
      time: frame.time,
      phase: clip.duration > EPS ? frame.time / clip.duration : 0,
      hipWorldPos,
      desiredFootWorldPos: world.get(geo.endJoint.id)?.pos ?? hipWorldPos,
      parentPose,
      upperScale: frame.pose[upperJoint.id]?.scale ?? upperJoint.restScale,
      lowerLocalPos: frame.pose[geo.lowerJoint.id]?.position ?? geo.lowerJoint.restPosition,
      lowerScale: frame.pose[geo.lowerJoint.id]?.scale ?? geo.lowerJoint.restScale,
      endLocalPos: frame.pose[geo.endJoint.id]?.position ?? geo.endJoint.restPosition,
    };
  });

const constraintSamples = (
  samples: readonly IkSample[],
  constraint: LimbConstraint,
  groundY: number,
): readonly IkSample[] => {
  if (constraint.kind === 'explicit') return samples;
  const targets = constraint.targets;
  return samples.map((sample) => {
    const phase = Math.max(0, Math.min(1, sample.phase));
    const { offset } = targets[Math.round(phase * (targets.length - 1))]!;
    const hip = sample.hipWorldPos;
    return {
      ...sample,
      desiredFootWorldPos: [hip[0] + offset[0], groundY + offset[1], hip[2] + offset[2]],
    };
  });
};

interface SolvedLimbRotations {
  readonly upperLocalQuat: Quat;
  readonly lowerLocalQuat: Quat;
}

const alignFromRest = (rest: Quat, localDir: Vec3, targetDir: Vec3): Quat =>
  mulQuat(quatBetweenVectors(rotateVec3ByQuat(localDir, rest), targetDir), rest);

const solveUniformUpperLimb = (
  geo: ResolvedLimbGeo,
  deltaLocal: Vec3,
  poleLocal: Vec3,
  upperLocalVec: Vec3,
  lowerScaledVec: Vec3,
): SolvedLimbRotations => {
  const ik = solveTwoBoneIk({
    rootPos: [0, 0, 0],
    targetPos: deltaLocal,
    poleDir: poleLocal,
    upperLen: length3(upperLocalVec),
    lowerLen: length3(lowerScaledVec),
  });
  const upperLocalQuat = alignFromRest(
    geo.upperJoint.restRotation,
    normalize3(upperLocalVec),
    ik.upperDir,
  );
  const lowerInParent = alignFromRest(
    mulQuat(upperLocalQuat, geo.lowerJoint.restRotation),
    normalize3(lowerScaledVec),
    ik.lowerDir,
  );
  return {
    upperLocalQuat,
    lowerLocalQuat: mulQuat(conjugateQuat(upperLocalQuat), lowerInParent),
  };
};

const alignKneeTwist = (
  swingQuat: Quat,
  upperLocalVec: Vec3,
  aimDir: Vec3,
  poleLocal: Vec3,
): Quat => {
  const swung = rotateVec3ByQuat(upperLocalVec, swingQuat);
  const perp = sub3(swung, scale3(aimDir, dot3(swung, aimDir)));
  const perpLen = length3(perp);
  if (perpLen <= 1e-5) return swingQuat;
  const kneeHat = scale3(perp, 1 / perpLen);
  const poleHat = orthogonalPole(aimDir, poleLocal);
  const phi = Math.atan2(dot3(aimDir, cross3(kneeHat, poleHat)), dot3(kneeHat, poleHat));
  return mulQuat(quatFromAxisAngle(aimDir, phi), swingQuat);
};

const solveNonUniformUpperLimb = (
  geo: ResolvedLimbGeo,
  sample: IkSample,
  deltaLocal: Vec3,
  poleLocal: Vec3,
  upperLocalVec: Vec3,
  lowerVec: Vec3,
): SolvedLimbRotations => {
  const su = sample.upperScale;
  const boneAxis = normalize3(sample.lowerLocalPos);
  const lowerRawLen = length3(lowerVec);
  const poleAtRest = rotateVec3ByQuat(poleLocal, conjugateQuat(geo.upperJoint.restRotation));
  const bendDir = orthogonalPole(boneAxis, [
    poleAtRest[0] / su[0],
    poleAtRest[1] / su[1],
    poleAtRest[2] / su[2],
  ]);
  const lowerDirAt = (t: number): Vec3 =>
    sub3(scale3(boneAxis, Math.cos(t)), scale3(bendDir, Math.sin(t)));
  const reachVecFor = (dir: Vec3): Vec3 =>
    mul3(su, add3(sample.lowerLocalPos, scale3(dir, lowerRawLen)));
  const aVec = scale3(su, lowerRawLen);
  const dMin = solveEllipsoidReachExtremum(upperLocalVec, aVec, 'min', poleAtRest);
  const dMax = solveEllipsoidReachExtremum(upperLocalVec, aVec, 'max', poleAtRest);
  const dist = length3(deltaLocal);
  const lowerDir = solveLowerDirectionForReach(
    lowerDirAt,
    (dir) => length3(reachVecFor(dir)),
    dMin,
    dMax,
    dist,
    0.97,
    bendDir,
  );
  const aimDir =
    dist > EPS
      ? scale3(deltaLocal, 1 / dist)
      : normalize3(rotateVec3ByQuat(reachVecFor(boneAxis), geo.upperJoint.restRotation));
  const swingQuat = alignFromRest(
    geo.upperJoint.restRotation,
    normalize3(reachVecFor(lowerDir)),
    aimDir,
  );
  return {
    upperLocalQuat: alignKneeTwist(swingQuat, upperLocalVec, aimDir, poleLocal),
    lowerLocalQuat: alignFromRest(geo.lowerJoint.restRotation, normalize3(lowerVec), lowerDir),
  };
};

/** Solve local `(upper, lower)` quaternions in the parent's affine local space (`L_parent^-1`). */
const solveLimbLocalRotations = (
  geo: ResolvedLimbGeo,
  sample: IkSample,
  targetWorldPos: Vec3,
  poleDirWorld: Vec3,
): SolvedLimbRotations | null => {
  const invParent = invertMat3(sample.parentPose.linear);
  const su = sample.upperScale;
  const lowerVec = mul3(sample.lowerScale, sample.endLocalPos);
  const upperLocalVec = mul3(su, sample.lowerLocalPos);
  if (
    !invParent ||
    length3(upperLocalVec) <= EPS ||
    length3(lowerVec) <= EPS ||
    su.some((s) => Math.abs(s) <= EPS)
  ) {
    return null;
  }
  const deltaLocal = mulMat3Vec3(invParent, sub3(targetWorldPos, sample.hipWorldPos));
  const poleLocal = mulMat3Vec3(invParent, poleDirWorld);
  const maxSu = Math.max(Math.abs(su[0]), Math.abs(su[1]), Math.abs(su[2]));
  if (Math.abs(su[0] - su[1]) <= EPS * maxSu && Math.abs(su[0] - su[2]) <= EPS * maxSu) {
    return solveUniformUpperLimb(
      geo,
      deltaLocal,
      poleLocal,
      upperLocalVec,
      scale3(lowerVec, su[0]),
    );
  }
  return solveNonUniformUpperLimb(geo, sample, deltaLocal, poleLocal, upperLocalVec, lowerVec);
};

/** Resolve the limb's joints; segment lengths and axes are measured per sampled pose. */
const resolveLimbJoints = (rigIndex: RigJointIndex, limb: IkLimbSpec) => {
  const upperJoint = rigIndex.byId.get(limb.chain[0]);
  const lowerJoint = rigIndex.byId.get(limb.chain[1]);
  const endJoint = rigIndex.byId.get(limb.endEffectorId);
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

const blendRotation = (frame: IkSampledFrame, id: string, solved: Quat, weight: number): void => {
  const curr = frame.pose[id]!;
  frame.pose[id] = {
    ...curr,
    rotation: slerpQuat(curr.rotation, solved, weight),
  };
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
  const targets = resolveFootLockTargets(samples, constraint.windows, groundY, 0.04);
  for (let i = 0; i < frames.length; i += 1) {
    const sample = samples[i]!;
    const target = targets[i]!;
    const sinks = sample.desiredFootWorldPos[1] < groundY - EPS;
    const weight =
      constraint.kind === 'gait' ? constraint.weight : Math.max(target.weight, sinks ? 1 : 0);
    if (weight === 0) continue;
    const solved = solveLimbLocalRotations(geo, sample, target.target, limb.pole);
    if (!solved) continue;
    blendRotation(frames[i]!, geo.upperJoint.id, solved.upperLocalQuat, weight);
    blendRotation(frames[i]!, geo.lowerJoint.id, solved.lowerLocalQuat, weight);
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

import { mulMat3Vec3 } from '../math/affine';
import { add3, cross3, dot3, length3, lerp3, mul3, normalize3, scale3, sub3 } from '../math/vec3';
import type { Vec3 } from '../model/identity';
import { rotateVec3ByQuat } from '../model/transform';
import type { IkLimbSpec, Quat, RigJoint } from './contract';
import type { LimbConstraint, SampledFrame } from './layers';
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
  quatToRotVec,
  slerpQuat,
} from './quat';
import { writeWorldTransforms, type ClipSpec, type RigJointIndex, type RigSpec } from './rigIndex';
import { IDENTITY_WORLD, invertMat3, localVectorOf, type WorldPose } from './worldPose';
import {
  EPS,
  IkConstraintError,
  resolveFootLockTargets,
  solveTwoBoneIk,
  type FootLockGateSpec,
  type ResolvedFootLockTarget,
} from './footLock';

const REACH_EPS = 1e-4;
const REFINE_DRIFT_TOL = 0.00015;
const MAX_REFINE_ITERS = 1024;
const MIN_REFINE_DT = 1 / 16384;

interface IkEntry {
  readonly limb: IkLimbSpec;
  readonly constraints: readonly LimbConstraint[];
}

interface IkSample {
  readonly time: number;
  readonly phase: number;
  readonly hipWorldPos: Vec3;
  readonly desiredFootWorldPos: Vec3;
  readonly authoredFootWorldQuat: Quat;
  readonly parentPose: WorldPose;
  readonly upperScale: Vec3;
  readonly lowerLocalPos: Vec3;
  readonly upperLocalVec: Vec3;
  readonly lowerVec: Vec3;
  readonly lowerScaledVec: Vec3 | null;
}

interface ResolvedLimbGeo {
  readonly upperJoint: RigJoint;
  readonly lowerJoint: RigJoint;
  readonly endJoint: RigJoint;
  readonly side: string;
  readonly groundY: number;
  readonly soleOffsetY: number;
  readonly restFootQuat: Quat;
  readonly restFootFwdXZ: readonly [number, number];
  readonly restPoleLocal: Vec3;
}

interface PreparedConstraintPlan {
  readonly entry: IkEntry;
  readonly geo: ResolvedLimbGeo;
  readonly constraint: LimbConstraint;
  readonly samples: readonly IkSample[];
  readonly targets: ResolvedFootLockTarget[];
  readonly exactReach: boolean;
  prevPoleLocal: Vec3;
}

interface ActiveFrameTarget {
  readonly plan: PreparedConstraintPlan;
  readonly sample: IkSample;
  readonly target: Vec3;
  readonly minReach: number;
  readonly maxReach: number;
}

const forwardXZ = (q: Quat): readonly [number, number] => {
  const fwd = rotateVec3ByQuat([0, 0, -1], q);
  const len = Math.hypot(fwd[0], fwd[2]);
  return len > EPS ? [fwd[0] / len, fwd[2] / len] : [0, -1];
};

const levelFootWorldQuat = (geo: ResolvedLimbGeo, authoredWorldQuat: Quat): Quat => {
  const auth = forwardXZ(authoredWorldQuat);
  const [rx, rz] = geo.restFootFwdXZ;
  const crossY = rz * auth[0] - rx * auth[1];
  const dot = rx * auth[0] + rz * auth[1];
  const yaw = Math.atan2(crossY, dot);
  return mulQuat(quatFromAxisAngle([0, 1, 0], yaw), geo.restFootQuat);
};

const resolveLimbJoints = (rigIndex: RigJointIndex, limb: IkLimbSpec) => {
  const upperJoint = rigIndex.byId.get(limb.chain[0]);
  const lowerJoint = rigIndex.byId.get(limb.chain[1]);
  const endJoint = rigIndex.byId.get(limb.endEffectorId);
  if (!upperJoint || !lowerJoint || !endJoint) return null;
  if (length3(lowerJoint.restPosition) <= EPS || length3(endJoint.restPosition) <= EPS) return null;
  return { upperJoint, lowerJoint, endJoint };
};

const resolveLimbGeo = (rigIndex: RigSpec, limb: IkLimbSpec): ResolvedLimbGeo | null => {
  const joints = resolveLimbJoints(rigIndex, limb);
  if (!joints) return null;
  const side = joints.endJoint.side ?? joints.upperJoint.side ?? limb.id;
  if (!limb.pole.every(Number.isFinite) || length3(limb.pole) <= EPS) {
    throw new IkConstraintError(
      'asset.invalid-ik-pole',
      side,
      -1,
      0,
      `IK invalid pole (${side}, limb=${limb.id}): pole must be finite and non-zero.`,
    );
  }
  const restEnd = rigIndex.restWorld.get(joints.endJoint.id);
  const groundY = limb.ground ?? 0;
  const soleOffsetY = (restEnd?.pos[1] ?? 0) - groundY;
  if (!Number.isFinite(soleOffsetY) || soleOffsetY < -EPS) {
    const residual = Number.isFinite(soleOffsetY) ? -soleOffsetY : NaN;
    throw new IkConstraintError(
      'asset.invalid-ik-sole',
      side,
      -1,
      residual,
      `IK invalid sole offset (${side}, limb=${limb.id}): rest end_effector Y=${(restEnd?.pos[1] ?? 0).toFixed(4)}u is below ground=${groundY.toFixed(4)}u (residual=${residual.toFixed(4)}u).`,
    );
  }
  const restFootQuat = restEnd?.quat ?? joints.endJoint.restRotation;
  return {
    ...joints,
    side,
    groundY,
    soleOffsetY,
    restFootQuat,
    restFootFwdXZ: forwardXZ(restFootQuat),
    restPoleLocal: normalize3(limb.pole),
  };
};

const applyGaitTargets = (
  samples: readonly IkSample[],
  constraint: LimbConstraint,
  restHipWorldPos: Vec3,
  limb: string,
  restFoot: Vec3,
  geo: ResolvedLimbGeo,
): readonly IkSample[] => {
  if (constraint.kind === 'explicit') return samples;
  return samples.map((sample) => {
    const { offset, yaw } = constraint.trajectory(limb, sample.phase, restFoot);
    const origin = constraint.bodyId ? [0, 0, 0] : restHipWorldPos;
    return {
      ...sample,
      authoredFootWorldQuat:
        yaw === undefined
          ? sample.authoredFootWorldQuat
          : mulQuat(quatFromAxisAngle([0, 1, 0], yaw), geo.restFootQuat),
      desiredFootWorldPos: [
        origin[0]! + offset[0],
        geo.groundY + geo.soleOffsetY + offset[1],
        origin[2]! + offset[2],
      ],
    };
  });
};

const ellipsoidExtrema = (sample: IkSample, geo: ResolvedLimbGeo, poleLocal: Vec3) => {
  const poleAtRest = rotateVec3ByQuat(poleLocal, conjugateQuat(geo.upperJoint.restRotation));
  const lowerRawLen = length3(sample.lowerVec);
  const aVec = scale3(sample.upperScale, lowerRawLen);
  return {
    poleAtRest,
    lowerRawLen,
    aVec,
    dMin: solveEllipsoidReachExtremum(sample.upperLocalVec, aVec, 'min', poleAtRest),
    dMax: solveEllipsoidReachExtremum(sample.upperLocalVec, aVec, 'max', poleAtRest),
  };
};

const reachBoundsForSample = (sample: IkSample, plan: PreparedConstraintPlan) => {
  const { upperLocalVec, lowerScaledVec } = sample;
  if (lowerScaledVec) {
    const uLen = length3(upperLocalVec);
    const lLen = length3(lowerScaledVec);
    return { minReach: Math.abs(uLen - lLen), maxReach: uLen + lLen };
  }
  const invParent = invertMat3(sample.parentPose.linear);
  const pole = plan.entry.limb.pole;
  const { aVec, dMin, dMax } = ellipsoidExtrema(
    sample,
    plan.geo,
    invParent ? mulMat3Vec3(invParent, pole) : pole,
  );
  return {
    minReach: length3(add3(upperLocalVec, mul3(aVec, dMin))),
    maxReach: length3(add3(upperLocalVec, mul3(aVec, dMax))),
  };
};

interface SolvedLimbRotations {
  readonly upperLocalQuat: Quat;
  readonly lowerLocalQuat: Quat;
  readonly poleUsedLocal: Vec3;
}

const alignFromRest = (rest: Quat, localDir: Vec3, targetDir: Vec3): Quat =>
  mulQuat(quatBetweenVectors(rotateVec3ByQuat(localDir, rest), targetDir), rest);

const solveUniformUpperLimb = (
  geo: ResolvedLimbGeo,
  deltaLocal: Vec3,
  poleLocal: Vec3,
  fallbackPoleLocal: Vec3,
  upperLocalVec: Vec3,
  lowerScaledVec: Vec3,
  softScale: number,
): SolvedLimbRotations => {
  const restUpperDir = normalize3(upperLocalVec);
  const ik = solveTwoBoneIk({
    rootPos: [0, 0, 0],
    targetPos: deltaLocal,
    poleDir: poleLocal,
    fallbackPole: fallbackPoleLocal,
    upperLen: length3(upperLocalVec),
    lowerLen: length3(lowerScaledVec),
    restUpperDir,
    softScale,
    side: geo.side,
  });
  const upperLocalQuat = alignFromRest(geo.upperJoint.restRotation, restUpperDir, ik.upperDir);
  const lowerInParent = alignFromRest(
    mulQuat(upperLocalQuat, geo.lowerJoint.restRotation),
    normalize3(lowerScaledVec),
    ik.lowerDir,
  );
  return {
    upperLocalQuat,
    lowerLocalQuat: mulQuat(conjugateQuat(upperLocalQuat), lowerInParent),
    poleUsedLocal: ik.poleUsed,
  };
};

const alignKneeTwist = (
  swingQuat: Quat,
  upperLocalVec: Vec3,
  aimDir: Vec3,
  poleLocal: Vec3,
  fallbackPoleLocal: Vec3,
): { readonly quat: Quat; readonly poleUsed: Vec3 } => {
  const poleHat = orthogonalPole(aimDir, poleLocal, fallbackPoleLocal);
  const swung = rotateVec3ByQuat(upperLocalVec, swingQuat);
  const perp = sub3(swung, scale3(aimDir, dot3(swung, aimDir)));
  const perpLen = length3(perp);
  if (perpLen <= 1e-5) return { quat: swingQuat, poleUsed: poleHat };
  const kneeHat = scale3(perp, 1 / perpLen);
  const phi = Math.atan2(dot3(aimDir, cross3(kneeHat, poleHat)), dot3(kneeHat, poleHat));
  return {
    quat: mulQuat(quatFromAxisAngle(aimDir, phi), swingQuat),
    poleUsed: poleHat,
  };
};

const solveNonUniformUpperLimb = (
  geo: ResolvedLimbGeo,
  sample: IkSample,
  deltaLocal: Vec3,
  poleLocal: Vec3,
  fallbackPoleLocal: Vec3,
  softScale: number,
): SolvedLimbRotations => {
  const su = sample.upperScale;
  const boneAxis = normalize3(sample.lowerLocalPos);
  const { lowerRawLen, poleAtRest, dMin, dMax } = ellipsoidExtrema(sample, geo, poleLocal);
  const bendDir = orthogonalPole(boneAxis, [
    poleAtRest[0] / su[0],
    poleAtRest[1] / su[1],
    poleAtRest[2] / su[2],
  ]);
  const lowerDirAt = (t: number): Vec3 =>
    sub3(scale3(boneAxis, Math.cos(t)), scale3(bendDir, Math.sin(t)));
  const reachVecFor = (dir: Vec3): Vec3 =>
    mul3(su, add3(sample.lowerLocalPos, scale3(dir, lowerRawLen)));
  const dist = length3(deltaLocal);
  const lowerDir = solveLowerDirectionForReach(
    lowerDirAt,
    (dir) => length3(reachVecFor(dir)),
    dMin,
    dMax,
    dist,
    softScale,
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
  const twisted = alignKneeTwist(
    swingQuat,
    sample.upperLocalVec,
    aimDir,
    poleLocal,
    fallbackPoleLocal,
  );
  return {
    upperLocalQuat: twisted.quat,
    lowerLocalQuat: alignFromRest(
      geo.lowerJoint.restRotation,
      normalize3(sample.lowerVec),
      lowerDir,
    ),
    poleUsedLocal: twisted.poleUsed,
  };
};

const blendRotation = (frame: SampledFrame, id: string, solved: Quat, weight: number): void => {
  const curr = frame.pose[id]!;
  frame.pose[id] = {
    position: curr.position,
    rotation: weight >= 1 - EPS ? solved : slerpQuat(curr.rotation, solved, weight),
    scale: curr.scale,
  };
};

const parentWorld = (joint: RigJoint, world: ReadonlyMap<string, WorldPose>) =>
  joint.parentId ? (world.get(joint.parentId) ?? IDENTITY_WORLD) : IDENTITY_WORLD;

const lowerBody = (
  frame: SampledFrame,
  parentJoint: RigJoint,
  maxDrop: number,
  worldBuf: Map<string, WorldPose>,
  rigIndex: RigJointIndex,
) => {
  const grandPose = parentWorld(parentJoint, worldBuf);
  const deltaLocal = localVectorOf(grandPose, [0, -maxDrop, 0]);
  const curr = frame.pose[parentJoint.id]!;
  frame.pose[parentJoint.id] = {
    position: add3(curr.position, deltaLocal),
    rotation: curr.rotation,
    scale: curr.scale,
  };
  writeWorldTransforms(rigIndex, frame.pose, worldBuf);
};

const solveSharedPelvisForGroup = (
  frame: SampledFrame,
  frameIndex: number,
  parentId: string | null,
  active: readonly ActiveFrameTarget[],
  rigIndex: RigJointIndex,
  worldBuf: Map<string, WorldPose>,
  lockedJoints: Set<string>,
): void => {
  let maxDrop = 0;
  let dropCulprit: ActiveFrameTarget | null = null;
  for (const item of active) {
    const hip = worldBuf.get(item.plan.geo.upperJoint.id)?.pos ?? item.sample.hipWorldPos;
    const dx = item.target[0] - hip[0];
    const dz = item.target[2] - hip[2];
    const hDist = Math.hypot(dx, dz);
    if (hDist > item.maxReach + REACH_EPS) {
      const residual = hDist - item.maxReach;
      throw new IkConstraintError(
        'asset.ik-unreachable',
        item.plan.geo.side,
        frameIndex,
        residual,
        `IK unreachable (${item.plan.geo.side}, limb=${item.plan.entry.limb.id}, sample=${frameIndex}@${item.sample.time.toFixed(4)}s): horizontal dist=${hDist.toFixed(4)}u > maxReach=${item.maxReach.toFixed(4)}u (residual=${residual.toFixed(4)}u).`,
      );
    }
    const maxHipY =
      item.target[1] + Math.sqrt(Math.max(0, item.maxReach * item.maxReach - hDist * hDist));
    const drop = hip[1] - maxHipY;
    if (drop > maxDrop) {
      maxDrop = drop;
      dropCulprit = item;
    }
  }
  if (maxDrop > REACH_EPS && dropCulprit) {
    const parentJoint = parentId ? rigIndex.byId.get(parentId) : undefined;
    if (!parentJoint || !parentJoint.channels.includes('position')) {
      throw new IkConstraintError(
        'asset.ik-unreachable',
        dropCulprit.plan.geo.side,
        frameIndex,
        maxDrop,
        `IK unreachable (${dropCulprit.plan.geo.side}, limb=${dropCulprit.plan.entry.limb.id}, sample=${frameIndex}@${dropCulprit.sample.time.toFixed(4)}s): required pelvis drop=${maxDrop.toFixed(4)}u without position channel.`,
      );
    }
    lowerBody(frame, parentJoint, maxDrop, worldBuf, rigIndex);
    lockedJoints.add(parentJoint.id);
  }
  for (const item of active) {
    const hip = worldBuf.get(item.plan.geo.upperJoint.id)?.pos ?? item.sample.hipWorldPos;
    const dist = length3(sub3(item.target, hip));
    if (dist > item.maxReach + REACH_EPS || dist < item.minReach - REACH_EPS) {
      const residual = dist > item.maxReach ? dist - item.maxReach : item.minReach - dist;
      throw new IkConstraintError(
        'asset.ik-unreachable',
        item.plan.geo.side,
        frameIndex,
        residual,
        `IK unreachable (${item.plan.geo.side}, limb=${item.plan.entry.limb.id}, sample=${frameIndex}@${item.sample.time.toFixed(4)}s): dist=${dist.toFixed(4)}u outside [${item.minReach.toFixed(4)}, ${item.maxReach.toFixed(4)}]u (residual=${residual.toFixed(4)}u).`,
      );
    }
  }
};

/**
 * Discontinuity dependencies of one limb solve: every joint whose channels feed the solved
 * pose (the upper joint's ancestors plus the limb's own joints) and the joints whose
 * rotations the solve writes.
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
  const outputs = [geo.upperJoint.id, geo.lowerJoint.id];
  if (geo.endJoint.channels.includes('rotation')) outputs.push(geo.endJoint.id);
  return { inputs, outputs };
};

const prepareConstraintPlans = (
  frames: readonly SampledFrame[],
  clip: ClipSpec,
  entries: readonly IkEntry[],
  worldBuf: Map<string, WorldPose>,
) => {
  const footLockSpecs: FootLockGateSpec[] = [];
  const loop = clip.loop === 'loop';
  const plans: PreparedConstraintPlan[] = [];
  for (const entry of entries) {
    const last = entry.constraints.at(-1);
    if (!last) continue;
    const geo = resolveLimbGeo(clip.rig, entry.limb);
    if (!geo)
      throw new IkConstraintError(
        'asset.ik-unreachable',
        entry.limb.id,
        -1,
        0,
        `IK limb ${entry.limb.id} needs two nonzero bind lengths.`,
      );
    if (last.windows.length) {
      footLockSpecs.push({
        limbId: entry.limb.id,
        side: geo.side,
        endEffectorId: entry.limb.endEffectorId,
        groundY: geo.groundY,
        soleOffsetY: geo.soleOffsetY,
        windows: last.windows,
        ...(last.kind === 'gait' ? { yawRate: last.yawRate } : {}),
        ...(last.groundVelocity ? { groundVelocity: last.groundVelocity } : {}),
      });
    }
    const authoredSamples = frames.map((frame) =>
      sampleFrameFromPose(frame, clip.duration, clip.rig, geo, worldBuf),
    );
    const restHipPos = clip.rig.restWorld.get(geo.upperJoint.id)?.pos ?? [0, 0, 0];
    for (const constraint of entry.constraints) {
      const samples = applyGaitTargets(
        authoredSamples,
        constraint,
        restHipPos,
        entry.limb.id,
        clip.rig.restWorld.get(geo.endJoint.id)!.pos,
        geo,
      );
      const targets = resolveFootLockTargets(samples, constraint.windows, geo.groundY, {
        soleOffsetY: geo.soleOffsetY,
        yawRate: constraint.kind === 'gait' ? constraint.yawRate : undefined,
        loop,
        side: geo.side,
        limbId: entry.limb.id,
        duration: clip.duration,
        groundVelocity: constraint.groundVelocity ?? entry.limb.groundVelocity,
      });
      plans.push({
        entry,
        geo,
        constraint,
        samples,
        targets,
        exactReach: constraint.kind === 'explicit' || constraint.weight >= 1 - EPS,
        prevPoleLocal: geo.restPoleLocal,
      });
    }
  }
  return { plans, footLockSpecs };
};

const lerpPose = (
  a: SampledFrame['pose'],
  b: SampledFrame['pose'],
  u: number,
): SampledFrame['pose'] => {
  const out: SampledFrame['pose'] = {};
  for (const id of Object.keys(a)) {
    const pa = a[id]!;
    const pb = b[id]!;
    out[id] = {
      position: lerp3(pa.position, pb.position, u),
      rotation: slerpQuat(pa.rotation, pb.rotation, u),
      scale: lerp3(pa.scale, pb.scale, u),
    };
  }
  return out;
};

const sampleFrameFromPose = (
  frame: SampledFrame,
  duration: number,
  rigIndex: RigJointIndex,
  geo: ResolvedLimbGeo,
  worldBuf: Map<string, WorldPose>,
): IkSample => {
  const world = writeWorldTransforms(rigIndex, frame.pose, worldBuf);
  const su = frame.pose[geo.upperJoint.id]?.scale ?? geo.upperJoint.restScale;
  const lower = frame.pose[geo.lowerJoint.id];
  const lowerLocalPos = lower?.position ?? geo.lowerJoint.restPosition;
  const lowerVec = mul3(
    lower?.scale ?? geo.lowerJoint.restScale,
    frame.pose[geo.endJoint.id]?.position ?? geo.endJoint.restPosition,
  );
  const tolerance = EPS * Math.max(Math.abs(su[0]), Math.abs(su[1]), Math.abs(su[2]));
  const uniform = Math.abs(su[0] - su[1]) <= tolerance && Math.abs(su[0] - su[2]) <= tolerance;
  const endPose = world.get(geo.endJoint.id);
  const hipWorldPos = world.get(geo.upperJoint.id)?.pos ?? [0, 0, 0];
  return {
    time: frame.time,
    phase: duration > EPS ? frame.time / duration : 0,
    hipWorldPos,
    desiredFootWorldPos: endPose?.pos ?? hipWorldPos,
    authoredFootWorldQuat: endPose?.quat ?? geo.restFootQuat,
    parentPose: parentWorld(geo.upperJoint, world),
    upperScale: su,
    lowerLocalPos,
    upperLocalVec: mul3(su, lowerLocalPos),
    lowerVec,
    lowerScaledVec: uniform ? scale3(lowerVec, su[0]) : null,
  };
};

const solveLimbOnFrame = (
  frame: SampledFrame,
  plan: PreparedConstraintPlan,
  sample: IkSample,
  targetPos: Vec3,
  weight: number,
  worldBuf: ReadonlyMap<string, WorldPose>,
): SolvedLimbRotations | null => {
  const { geo, prevPoleLocal } = plan;
  const { upperLocalVec, lowerVec, lowerScaledVec } = sample;
  const invParent = invertMat3(parentWorld(geo.upperJoint, worldBuf).linear);
  if (
    !invParent ||
    length3(upperLocalVec) <= EPS ||
    length3(lowerVec) <= EPS ||
    sample.upperScale.some((s) => Math.abs(s) <= EPS)
  )
    return null;
  const hip = worldBuf.get(geo.upperJoint.id)?.pos ?? sample.hipWorldPos;
  const delta = mulMat3Vec3(invParent, sub3(targetPos, hip));
  const pole = mulMat3Vec3(invParent, plan.entry.limb.pole);
  const softScale = plan.exactReach ? 1 : 0.97;
  const solved = lowerScaledVec
    ? solveUniformUpperLimb(
        geo,
        delta,
        pole,
        prevPoleLocal,
        upperLocalVec,
        lowerScaledVec,
        softScale,
      )
    : solveNonUniformUpperLimb(geo, sample, delta, pole, prevPoleLocal, softScale);
  blendRotation(frame, plan.geo.upperJoint.id, solved.upperLocalQuat, weight);
  blendRotation(frame, plan.geo.lowerJoint.id, solved.lowerLocalQuat, weight);
  return solved;
};

const midpointTarget = (plan: PreparedConstraintPlan, idx: number): ResolvedFootLockTarget => {
  const a = plan.targets[idx]!;
  const b = plan.targets[idx + 1]!;
  const locked = a.weight > 0 && b.weight > 0 && a.groupIndex === b.groupIndex;
  return {
    target: lerp3(a.target, b.target, 0.5),
    weight: locked ? 1 : 0,
    groupIndex: locked ? a.groupIndex : -1,
  };
};

const midpointLockError = (
  plans: readonly PreparedConstraintPlan[],
  idx: number,
  worldBuf: ReadonlyMap<string, WorldPose>,
): number => {
  let worst = 0;
  for (const plan of plans) {
    const mid = midpointTarget(plan, idx);
    if (!mid.weight) continue;
    const pos = worldBuf.get(plan.geo.endJoint.id)?.pos;
    if (!pos) continue;
    const d = length3(sub3(pos, mid.target));
    if (d > worst) worst = d;
  }
  return worst;
};

const collectBoundaryTimes = (duration: number, entries: readonly IkEntry[]): number[] => {
  const times = new Set<number>();
  for (const entry of entries) {
    for (const c of entry.constraints) {
      for (const w of c.windows) {
        if (w.start > EPS && w.start < 1 - EPS) times.add(Number((w.start * duration).toFixed(6)));
        if (w.end > EPS && w.end < 1 - EPS) times.add(Number((w.end * duration).toFixed(6)));
      }
    }
  }
  return [...times].sort((a, b) => a - b);
};

const ensureWindowBoundaryFrames = (
  frames: SampledFrame[],
  clip: ClipSpec,
  entries: readonly IkEntry[],
): void => {
  if (clip.duration <= EPS || frames.length < 2) return;
  for (const t of collectBoundaryTimes(clip.duration, entries)) {
    let idx = 0;
    while (idx < frames.length && frames[idx]!.time < t - EPS) idx += 1;
    if (idx === 0 || idx >= frames.length || Math.abs(frames[idx]!.time - t) <= EPS) continue;
    const prev = frames[idx - 1]!;
    const next = frames[idx]!;
    const u = (t - prev.time) / Math.max(EPS, next.time - prev.time);
    frames.splice(idx, 0, { time: t, pose: lerpPose(prev.pose, next.pose, u) });
  }
};

const refineNearExtensionMidpoints = (
  frames: SampledFrame[],
  clip: ClipSpec,
  groups: ReadonlyMap<string | null, readonly PreparedConstraintPlan[]>,
  allPlans: readonly PreparedConstraintPlan[],
  worldBuf: Map<string, WorldPose>,
  lockedJoints: Set<string>,
): void => {
  const lockedPlans = allPlans.filter((p) => p.exactReach);
  if (lockedPlans.length === 0) return;
  let inserted = 0;
  let idx = 0;
  while (idx + 1 < frames.length && inserted < MAX_REFINE_ITERS) {
    const fa = frames[idx]!;
    const fb = frames[idx + 1]!;
    if (fb.time - fa.time < MIN_REFINE_DT * 2) {
      idx += 1;
      continue;
    }
    const midPose = lerpPose(fa.pose, fb.pose, 0.5);
    writeWorldTransforms(clip.rig, midPose, worldBuf);
    if (midpointLockError(lockedPlans, idx, worldBuf) <= REFINE_DRIFT_TOL) {
      idx += 1;
      continue;
    }
    const midFrame: SampledFrame = {
      time: 0.5 * (fa.time + fb.time),
      pose: midPose,
    };
    for (const plan of allPlans) {
      plan.targets.splice(idx + 1, 0, midpointTarget(plan, idx));
    }
    for (const [parentId, groupPlans] of groups) {
      solveGroupAtFrame(midFrame, idx, parentId, groupPlans, clip, worldBuf, lockedJoints, true);
    }
    frames.splice(idx + 1, 0, midFrame);
    inserted += 1;
  }
};
const orientEndJointForPlan = (
  frame: SampledFrame,
  plan: PreparedConstraintPlan,
  authoredFootWorldQuat: Quat,
  rigIndex: RigJointIndex,
  worldBuf: Map<string, WorldPose>,
  swing = false,
): void => {
  if (!plan.geo.endJoint.channels.includes('rotation')) return;
  writeWorldTransforms(rigIndex, frame.pose, worldBuf);
  const lowerWorld = worldBuf.get(plan.geo.lowerJoint.id);
  if (!lowerWorld) return;
  let targetFootWorld = levelFootWorldQuat(plan.geo, authoredFootWorldQuat);
  if (swing) {
    const foot = worldBuf.get(plan.geo.endJoint.id)!;
    const lift = Math.max(0, foot.pos[1] - plan.geo.groundY - plan.geo.soleOffsetY);
    // IK has no toe marker. Limit the longest standard toe's arc length to the available lift.
    const limit = lift / Math.hypot(3.25, plan.geo.soleOffsetY);
    const relative = mulQuat(conjugateQuat(targetFootWorld), foot.quat);
    const [x, y, z] = rotateVec3ByQuat([0, 0, -1], relative);
    const pitch = Math.atan2(y, Math.hypot(x, z));
    targetFootWorld = mulQuat(
      targetFootWorld,
      quatFromAxisAngle([1, 0, 0], Math.max(-limit, Math.min(limit, pitch))),
    );
  }
  blendRotation(
    frame,
    plan.geo.endJoint.id,
    mulQuat(conjugateQuat(lowerWorld.quat), targetFootWorld),
    1,
  );
};

// Reducing any parent independently also moves its loaded descendants.
const markLockedAncestors = (
  id: string,
  rigIndex: RigJointIndex,
  lockedJoints: Set<string>,
): void => {
  for (
    let joint = rigIndex.byId.get(id);
    joint;
    joint = joint.parentId ? rigIndex.byId.get(joint.parentId) : undefined
  )
    lockedJoints.add(joint.id);
};

export const rotationViolation = (joint: RigJoint, local: Quat) => {
  if (!joint.limits) return;
  const rotation = quatToRotVec(mulQuat(conjugateQuat(joint.restRotation), local));
  for (const [axis, key] of (['pitch', 'yaw', 'roll'] as const).entries()) {
    const range = joint.limits[key];
    if (!range) continue;
    const degrees = (rotation[axis]! * 180) / Math.PI;
    const excess = Math.max(range[0] - degrees, degrees - range[1]);
    if (excess > REACH_EPS) return { key, degrees, range, excess };
  }
};

const checkLimbLimits = (frame: SampledFrame, plan: PreparedConstraintPlan, index: number) => {
  for (const joint of [plan.geo.upperJoint, plan.geo.lowerJoint, plan.geo.endJoint]) {
    const violation = rotationViolation(joint, frame.pose[joint.id]!.rotation);
    if (!violation) continue;
    const { key, degrees, range, excess } = violation;
    throw new IkConstraintError(
      'asset.ik-unreachable',
      plan.geo.side,
      index,
      excess,
      `IK unreachable (limb=${plan.entry.limb.id}, sample=${index}): ${joint.id} ${key}=${degrees.toFixed(3)}deg outside [${range}].`,
    );
  }
};

const solvePlanAtFrame = (
  frame: SampledFrame,
  plan: PreparedConstraintPlan,
  frameIndex: number,
  rigIndex: RigJointIndex,
  worldBuf: Map<string, WorldPose>,
  lockedJoints: Set<string>,
): void => {
  const target = plan.targets[frameIndex]!;
  const weight = plan.constraint.kind === 'gait' ? plan.constraint.weight : target.weight;
  if (weight === 0) return;
  const sample = plan.samples[frameIndex]!;
  const solved = solveLimbOnFrame(frame, plan, sample, target.target, weight, worldBuf);
  if (!solved) return;
  plan.prevPoleLocal = solved.poleUsedLocal;
  if (!plan.exactReach) return;
  const { constraint } = plan;
  const indexed = constraint.kind === 'gait' && constraint.bodyId !== undefined;
  const swing = !indexed && target.weight === 0;
  if (swing && (constraint.kind !== 'gait' || length3(constraint.groundVelocity) <= EPS)) return;
  markLockedAncestors(plan.geo.endJoint.id, rigIndex, lockedJoints);
  orientEndJointForPlan(frame, plan, sample.authoredFootWorldQuat, rigIndex, worldBuf, swing);
  if (indexed) checkLimbLimits(frame, plan, frameIndex);
};

// Fit the complete authored vertical curve beneath every stance reach ceiling.
// Moving the baseline once preserves bounce through support transfers and flight.
const stanceDrop = (plans: readonly PreparedConstraintPlan[]) => {
  let drop = 0;
  for (const plan of plans) {
    if (plan.constraint.kind !== 'gait' || !plan.constraint.bodyId || !plan.exactReach) continue;
    plan.targets.forEach(({ target, weight }, i) => {
      if (!weight) return;
      const sample = plan.samples[i]!;
      const { maxReach } = reachBoundsForSample(sample, plan);
      const [x, y, z] = sub3(sample.hipWorldPos, target);
      const height = Math.sqrt(Math.max(0, maxReach ** 2 - x * x - z * z));
      // Keep a small bend at maximum extension so interpolation stays well conditioned.
      drop = Math.max(drop, y - height + maxReach * 0.015);
    });
  }
  return drop;
};

const solveGroupAtFrame = (
  frame: SampledFrame,
  frameIndex: number,
  parentId: string | null,
  groupPlans: readonly PreparedConstraintPlan[],
  clip: ClipSpec,
  worldBuf: Map<string, WorldPose>,
  lockedJoints: Set<string>,
  midpoint = false,
): void => {
  const rigIndex = clip.rig;
  const activeLocked: ActiveFrameTarget[] = [];
  for (const plan of groupPlans) {
    const target = plan.targets[midpoint ? frameIndex + 1 : frameIndex]!;
    if (!plan.exactReach || target.weight === 0) continue;
    const sample = midpoint
      ? sampleFrameFromPose(frame, clip.duration, rigIndex, plan.geo, worldBuf)
      : plan.samples[frameIndex]!;
    activeLocked.push({
      plan,
      sample,
      target: target.target,
      ...reachBoundsForSample(sample, plan),
    });
  }
  if (activeLocked.length > 0) {
    solveSharedPelvisForGroup(
      frame,
      frameIndex,
      parentId,
      activeLocked,
      rigIndex,
      worldBuf,
      lockedJoints,
    );
  }
  if (midpoint) {
    for (const { plan, sample, target } of activeLocked) {
      if (solveLimbOnFrame(frame, plan, sample, target, 1, worldBuf))
        orientEndJointForPlan(frame, plan, sample.authoredFootWorldQuat, rigIndex, worldBuf);
    }
    return;
  }
  for (const plan of groupPlans) {
    solvePlanAtFrame(frame, plan, frameIndex, rigIndex, worldBuf, lockedJoints);
  }
};

/**
 * Multi-limb IK pass across all limbs on a clip.
 * Decimation and lock validation use the joints and contacts resolved during the solve.
 */
export const applyIkPass = (
  frames: SampledFrame[],
  clip: ClipSpec,
  entries: readonly IkEntry[],
) => {
  const lockedJoints = new Set<string>();
  if (clip.source && clip.source.kind !== 'flight')
    for (const { joint } of clip.source.loads) markLockedAncestors(joint, clip.rig, lockedJoints);
  const worldBuf = new Map<string, WorldPose>();
  ensureWindowBoundaryFrames(frames, clip, entries);
  const { plans, footLockSpecs } = prepareConstraintPlans(frames, clip, entries, worldBuf);
  if (plans.length === 0) return { lockedJoints, footLockSpecs };

  const groups = new Map<string | null, PreparedConstraintPlan[]>();
  for (const plan of plans) {
    const pid =
      (plan.constraint.kind === 'gait' ? plan.constraint.bodyId : undefined) ??
      plan.geo.upperJoint.parentId;
    const list = groups.get(pid);
    if (list) list.push(plan);
    else groups.set(pid, [plan]);
  }

  const drops = new Map([...groups].map(([id, group]) => [id, stanceDrop(group)]));
  for (let i = 0; i < frames.length; i += 1) {
    const frame = frames[i]!;
    writeWorldTransforms(clip.rig, frame.pose, worldBuf);
    for (const [parentId, groupPlans] of groups) {
      const drop = drops.get(parentId)!;
      if (parentId && drop > 0)
        lowerBody(frame, clip.rig.byId.get(parentId)!, drop, worldBuf, clip.rig);
      solveGroupAtFrame(frame, i, parentId, groupPlans, clip, worldBuf, lockedJoints);
    }
  }
  refineNearExtensionMidpoints(frames, clip, groups, plans, worldBuf, lockedJoints);
  return { lockedJoints, footLockSpecs };
};

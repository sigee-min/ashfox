import { add3, cross3, dot3, length3, mul3, normalize3, scale3, sub3 } from '../math/vec3';
import type { Vec3 } from '../model/identity';
import type { ClipSpec, IkLimbSpec, Quat, RigJoint } from './contract';
import type { LimbConstraint } from './layers';
import {
  orthogonalPole,
  solveEllipsoidReachExtremum,
  solveLowerDirectionForReach,
} from './ellipsoidReach';
import {
  IDENTITY_QUAT,
  conjugateQuat,
  mulQuat,
  quatFromAxisAngle,
  quatToRotVec,
  rotateVec3ByQuat,
  slerpQuat,
} from './quat';
import { writeWorldTransforms, type RigJointIndex } from './rigIndex';
import {
  IDENTITY_WORLD,
  invertMat3,
  localVectorOf,
  mulMat3Vec3,
  type WorldPose,
} from './worldPose';
import {
  EPS,
  IkConstraintError,
  resolveFootLockTargets,
  solveTwoBoneIk,
  type ResolvedFootLockTarget,
} from './footLock';

export { IkConstraintError };

const REACH_EPS = 1e-4;
const REFINE_DRIFT_TOL = 0.00015;
const MAX_REFINE_ITERS = 1024;
const MIN_REFINE_DT = 1 / 16384;

interface IkSampledFrame {
  readonly time: number;
  readonly pose: Record<
    string,
    { readonly position: Vec3; readonly rotation: Quat; readonly scale: Vec3 }
  >;
}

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
  readonly lowerScale: Vec3;
  readonly endLocalPos: Vec3;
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
  readonly targets: readonly ResolvedFootLockTarget[];
  readonly exactReach: boolean;
  prevPoleLocal: Vec3;
}

interface ActiveFrameTarget {
  readonly plan: PreparedConstraintPlan;
  readonly sample: IkSample;
  readonly target: Vec3;
  readonly weight: number;
  readonly minReach: number;
  readonly maxReach: number;
}

const isFiniteVec3 = (v: Vec3): boolean =>
  Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]);

const computeRestWorld = (
  rigIndex: RigJointIndex,
  out: Map<string, WorldPose>,
): Map<string, WorldPose> => {
  const restPose: Record<
    string,
    { readonly position: Vec3; readonly rotation: Quat; readonly scale: Vec3 }
  > = {};
  for (const { joint } of rigIndex.order) {
    restPose[joint.id] = {
      position: joint.restPosition,
      rotation: joint.restRotation,
      scale: joint.restScale,
    };
  }
  return writeWorldTransforms(rigIndex, restPose, out);
};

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

const resolveLimbGeo = (
  rigIndex: RigJointIndex,
  limb: IkLimbSpec,
  restWorld: ReadonlyMap<string, WorldPose>,
): ResolvedLimbGeo | null => {
  const joints = resolveLimbJoints(rigIndex, limb);
  if (!joints) return null;
  const side = joints.endJoint.side ?? joints.upperJoint.side ?? limb.id;
  if (!isFiniteVec3(limb.pole) || length3(limb.pole) <= EPS) {
    throw new IkConstraintError(
      'asset.invalid-ik-pole',
      side,
      -1,
      0,
      `IK invalid pole (${side}, limb=${limb.id}): pole must be finite and non-zero.`,
    );
  }
  const restEnd = restWorld.get(joints.endJoint.id);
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

const buildIkSamples = (
  frames: readonly IkSampledFrame[],
  clip: ClipSpec,
  rigIndex: RigJointIndex,
  geo: ResolvedLimbGeo,
  worldBuf: Map<string, WorldPose>,
): readonly IkSample[] =>
  frames.map((frame) => {
    const world = writeWorldTransforms(rigIndex, frame.pose, worldBuf);
    const parentPose = geo.upperJoint.parentId
      ? (world.get(geo.upperJoint.parentId) ?? IDENTITY_WORLD)
      : IDENTITY_WORLD;
    const endPose = world.get(geo.endJoint.id);
    const hipWorldPos = world.get(geo.upperJoint.id)?.pos ?? [0, 0, 0];
    return {
      time: frame.time,
      phase: clip.duration > EPS ? frame.time / clip.duration : 0,
      hipWorldPos,
      desiredFootWorldPos: endPose?.pos ?? hipWorldPos,
      authoredFootWorldQuat: endPose?.quat ?? geo.restFootQuat,
      parentPose,
      upperScale: frame.pose[geo.upperJoint.id]?.scale ?? geo.upperJoint.restScale,
      lowerLocalPos: frame.pose[geo.lowerJoint.id]?.position ?? geo.lowerJoint.restPosition,
      lowerScale: frame.pose[geo.lowerJoint.id]?.scale ?? geo.lowerJoint.restScale,
      endLocalPos: frame.pose[geo.endJoint.id]?.position ?? geo.endJoint.restPosition,
    };
  });

const applyGaitTargets = (
  samples: readonly IkSample[],
  constraint: LimbConstraint,
  restHipWorldPos: Vec3,
  limb: string,
  restFoot: Vec3,
  restQuat: Quat,
  groundY: number,
  soleOffsetY: number,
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
          : mulQuat(quatFromAxisAngle([0, 1, 0], yaw), restQuat),
      desiredFootWorldPos: [
        origin[0]! + offset[0],
        groundY + soleOffsetY + offset[1],
        origin[2]! + offset[2],
      ],
    };
  });
};

const reachBoundsForSample = (
  sample: IkSample,
  geo: ResolvedLimbGeo,
  poleWorld: Vec3,
): { readonly minReach: number; readonly maxReach: number } => {
  const su = sample.upperScale;
  const upperLocalVec = mul3(su, sample.lowerLocalPos);
  const lowerVec = mul3(sample.lowerScale, sample.endLocalPos);
  const maxSu = Math.max(Math.abs(su[0]), Math.abs(su[1]), Math.abs(su[2]));
  if (Math.abs(su[0] - su[1]) <= EPS * maxSu && Math.abs(su[0] - su[2]) <= EPS * maxSu) {
    const uLen = length3(upperLocalVec);
    const lLen = length3(scale3(lowerVec, su[0]));
    return { minReach: Math.abs(uLen - lLen), maxReach: uLen + lLen };
  }
  const invParent = invertMat3(sample.parentPose.linear);
  const poleLocal = invParent ? mulMat3Vec3(invParent, poleWorld) : poleWorld;
  const poleAtRest = rotateVec3ByQuat(poleLocal, conjugateQuat(geo.upperJoint.restRotation));
  const aVec = scale3(su, length3(lowerVec));
  const dMin = solveEllipsoidReachExtremum(upperLocalVec, aVec, 'min', poleAtRest);
  const dMax = solveEllipsoidReachExtremum(upperLocalVec, aVec, 'max', poleAtRest);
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

const exactQuatBetween = (from: Vec3, to: Vec3): Quat => {
  const fl = length3(from);
  const tl = length3(to);
  if (fl <= EPS || tl <= EPS) return IDENTITY_QUAT;
  const f = scale3(from, 1 / fl);
  const t = scale3(to, 1 / tl);
  const dot = dot3(f, t);
  if (dot >= 1 - 1e-15) return IDENTITY_QUAT;
  if (dot <= -1 + 1e-12) {
    const ortho: Vec3 = Math.abs(f[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
    return quatFromAxisAngle(cross3(f, ortho), Math.PI);
  }
  const c = cross3(f, t);
  const w = 1 + dot;
  const inv = 1 / Math.hypot(c[0], c[1], c[2], w);
  return [c[0] * inv, c[1] * inv, c[2] * inv, w * inv];
};

const alignFromRest = (rest: Quat, localDir: Vec3, targetDir: Vec3): Quat =>
  mulQuat(exactQuatBetween(rotateVec3ByQuat(localDir, rest), targetDir), rest);

const solveUniformUpperLimb = (
  geo: ResolvedLimbGeo,
  deltaLocal: Vec3,
  poleLocal: Vec3,
  fallbackPoleLocal: Vec3,
  upperLocalVec: Vec3,
  lowerScaledVec: Vec3,
  softScale: number,
): SolvedLimbRotations => {
  const ik = solveTwoBoneIk({
    rootPos: [0, 0, 0],
    targetPos: deltaLocal,
    poleDir: poleLocal,
    fallbackPole: fallbackPoleLocal,
    upperLen: length3(upperLocalVec),
    lowerLen: length3(lowerScaledVec),
    restUpperDir: normalize3(upperLocalVec),
    restLowerDir: normalize3(lowerScaledVec),
    softScale,
    side: geo.side,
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
  return { quat: mulQuat(quatFromAxisAngle(aimDir, phi), swingQuat), poleUsed: poleHat };
};

const solveNonUniformUpperLimb = (
  geo: ResolvedLimbGeo,
  sample: IkSample,
  deltaLocal: Vec3,
  poleLocal: Vec3,
  fallbackPoleLocal: Vec3,
  upperLocalVec: Vec3,
  lowerVec: Vec3,
  softScale: number,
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
  const twisted = alignKneeTwist(swingQuat, upperLocalVec, aimDir, poleLocal, fallbackPoleLocal);
  return {
    upperLocalQuat: twisted.quat,
    lowerLocalQuat: alignFromRest(geo.lowerJoint.restRotation, normalize3(lowerVec), lowerDir),
    poleUsedLocal: twisted.poleUsed,
  };
};

const solveLimbLocalRotations = (
  geo: ResolvedLimbGeo,
  parentPose: WorldPose,
  hipWorldPos: Vec3,
  sample: IkSample,
  targetWorldPos: Vec3,
  poleDirWorld: Vec3,
  fallbackPoleLocal: Vec3,
  softScale: number,
): SolvedLimbRotations | null => {
  const invParent = invertMat3(parentPose.linear);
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
  const deltaLocal = mulMat3Vec3(invParent, sub3(targetWorldPos, hipWorldPos));
  const poleLocal = mulMat3Vec3(invParent, poleDirWorld);
  const maxSu = Math.max(Math.abs(su[0]), Math.abs(su[1]), Math.abs(su[2]));
  if (Math.abs(su[0] - su[1]) <= EPS * maxSu && Math.abs(su[0] - su[2]) <= EPS * maxSu) {
    return solveUniformUpperLimb(
      geo,
      deltaLocal,
      poleLocal,
      fallbackPoleLocal,
      upperLocalVec,
      scale3(lowerVec, su[0]),
      softScale,
    );
  }
  return solveNonUniformUpperLimb(
    geo,
    sample,
    deltaLocal,
    poleLocal,
    fallbackPoleLocal,
    upperLocalVec,
    lowerVec,
    softScale,
  );
};

const blendRotation = (frame: IkSampledFrame, id: string, solved: Quat, weight: number): void => {
  const curr = frame.pose[id]!;
  frame.pose[id] = {
    position: curr.position,
    rotation: weight >= 1 - EPS ? solved : slerpQuat(curr.rotation, solved, weight),
    scale: curr.scale,
  };
};

const lowerBody = (
  frame: IkSampledFrame,
  parentJoint: RigJoint,
  maxDrop: number,
  worldBuf: Map<string, WorldPose>,
  rigIndex: RigJointIndex,
) => {
  const grandPose = parentJoint.parentId
    ? (worldBuf.get(parentJoint.parentId) ?? IDENTITY_WORLD)
    : IDENTITY_WORLD;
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
  frame: IkSampledFrame,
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
  frames: readonly IkSampledFrame[],
  clip: ClipSpec,
  entries: readonly IkEntry[],
  rigIndex: RigJointIndex,
  restWorld: ReadonlyMap<string, WorldPose>,
  worldBuf: Map<string, WorldPose>,
): readonly PreparedConstraintPlan[] => {
  const loop = clip.loop === 'loop';
  const plans: PreparedConstraintPlan[] = [];
  for (const entry of entries) {
    if (entry.constraints.length === 0) continue;
    const geo = resolveLimbGeo(rigIndex, entry.limb, restWorld);
    if (!geo)
      throw new IkConstraintError(
        'asset.ik-unreachable',
        entry.limb.id,
        -1,
        0,
        `IK limb ${entry.limb.id} needs two nonzero bind lengths.`,
      );
    const authoredSamples = buildIkSamples(frames, clip, rigIndex, geo, worldBuf);
    const restHipPos = restWorld.get(geo.upperJoint.id)?.pos ?? [0, 0, 0];
    for (const constraint of entry.constraints) {
      const samples = applyGaitTargets(
        authoredSamples,
        constraint,
        restHipPos,
        entry.limb.id,
        restWorld.get(geo.endJoint.id)!.pos,
        geo.restFootQuat,
        geo.groundY,
        geo.soleOffsetY,
      );
      const targets = resolveFootLockTargets(samples, constraint.windows, geo.groundY, {
        soleOffsetY: geo.soleOffsetY,
        yawRate: constraint.kind === 'gait' ? constraint.yawRate : entry.limb.yawRate,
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
        exactReach:
          constraint.kind === 'explicit' ||
          (constraint.kind === 'gait' && constraint.weight >= 1 - EPS),
        prevPoleLocal: geo.restPoleLocal,
      });
    }
  }
  return plans;
};

const interpolatePose = (
  a: IkSampledFrame['pose'],
  b: IkSampledFrame['pose'],
): IkSampledFrame['pose'] => {
  const out: Record<
    string,
    { readonly position: Vec3; readonly rotation: Quat; readonly scale: Vec3 }
  > = {};
  for (const id of Object.keys(a)) {
    const pa = a[id]!;
    const pb = b[id]!;
    out[id] = {
      position: [
        0.5 * (pa.position[0] + pb.position[0]),
        0.5 * (pa.position[1] + pb.position[1]),
        0.5 * (pa.position[2] + pb.position[2]),
      ],
      rotation: slerpQuat(pa.rotation, pb.rotation, 0.5),
      scale: [
        0.5 * (pa.scale[0] + pb.scale[0]),
        0.5 * (pa.scale[1] + pb.scale[1]),
        0.5 * (pa.scale[2] + pb.scale[2]),
      ],
    };
  }
  return out;
};

const sampleFrameFromPose = (
  frame: IkSampledFrame,
  duration: number,
  rigIndex: RigJointIndex,
  geo: ResolvedLimbGeo,
  worldBuf: Map<string, WorldPose>,
): IkSample => {
  const world = writeWorldTransforms(rigIndex, frame.pose, worldBuf);
  const parentPose = geo.upperJoint.parentId
    ? (world.get(geo.upperJoint.parentId) ?? IDENTITY_WORLD)
    : IDENTITY_WORLD;
  const endPose = world.get(geo.endJoint.id);
  const hipWorldPos = world.get(geo.upperJoint.id)?.pos ?? [0, 0, 0];
  return {
    time: frame.time,
    phase: duration > EPS ? frame.time / duration : 0,
    hipWorldPos,
    desiredFootWorldPos: endPose?.pos ?? hipWorldPos,
    authoredFootWorldQuat: endPose?.quat ?? geo.restFootQuat,
    parentPose,
    upperScale: frame.pose[geo.upperJoint.id]?.scale ?? geo.upperJoint.restScale,
    lowerLocalPos: frame.pose[geo.lowerJoint.id]?.position ?? geo.lowerJoint.restPosition,
    lowerScale: frame.pose[geo.lowerJoint.id]?.scale ?? geo.lowerJoint.restScale,
    endLocalPos: frame.pose[geo.endJoint.id]?.position ?? geo.endJoint.restPosition,
  };
};

const solveFrameGroup = (
  frame: IkSampledFrame,
  frameIndex: number,
  parentId: string | null,
  activeLocked: readonly ActiveFrameTarget[],
  rigIndex: RigJointIndex,
  worldBuf: Map<string, WorldPose>,
  lockedJoints: Set<string>,
): void => {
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
  for (const item of activeLocked) {
    const parentPose = item.plan.geo.upperJoint.parentId
      ? (worldBuf.get(item.plan.geo.upperJoint.parentId) ?? IDENTITY_WORLD)
      : IDENTITY_WORLD;
    const hipWorldPos = worldBuf.get(item.plan.geo.upperJoint.id)?.pos ?? item.sample.hipWorldPos;
    const solved = solveLimbLocalRotations(
      item.plan.geo,
      parentPose,
      hipWorldPos,
      item.sample,
      item.target,
      item.plan.entry.limb.pole,
      item.plan.prevPoleLocal,
      1,
    );
    if (!solved) continue;
    blendRotation(frame, item.plan.geo.upperJoint.id, solved.upperLocalQuat, 1);
    blendRotation(frame, item.plan.geo.lowerJoint.id, solved.lowerLocalQuat, 1);
    if (item.plan.geo.endJoint.channels.includes('rotation')) {
      writeWorldTransforms(rigIndex, frame.pose, worldBuf);
      const lowerWorld = worldBuf.get(item.plan.geo.lowerJoint.id);
      if (lowerWorld) {
        const targetFootWorld = levelFootWorldQuat(
          item.plan.geo,
          item.sample.authoredFootWorldQuat,
        );
        blendRotation(
          frame,
          item.plan.geo.endJoint.id,
          mulQuat(conjugateQuat(lowerWorld.quat), targetFootWorld),
          1,
        );
      }
    }
  }
};

const lerpMidVec3 = (a: Vec3, b: Vec3): Vec3 => [
  0.5 * (a[0] + b[0]),
  0.5 * (a[1] + b[1]),
  0.5 * (a[2] + b[2]),
];

const midpointLockError = (
  plans: readonly PreparedConstraintPlan[],
  idx: number,
  worldBuf: ReadonlyMap<string, WorldPose>,
): number => {
  let worst = 0;
  for (const plan of plans) {
    const aT = plan.targets[idx];
    const bT = plan.targets[idx + 1];
    if (!aT || !bT || aT.weight === 0 || bT.weight === 0 || aT.groupIndex !== bT.groupIndex) {
      continue;
    }
    const pos = worldBuf.get(plan.geo.endJoint.id)?.pos;
    if (!pos) continue;
    const mid = lerpMidVec3(aT.target, bT.target);
    const d = Math.hypot(pos[0] - mid[0], pos[1] - mid[1], pos[2] - mid[2]);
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

const lerpPoseAt = (fa: IkSampledFrame, fb: IkSampledFrame, t: number): IkSampledFrame['pose'] => {
  const u = (t - fa.time) / Math.max(EPS, fb.time - fa.time);
  const pose: IkSampledFrame['pose'] = {};
  for (const id of Object.keys(fa.pose)) {
    const pa = fa.pose[id]!;
    const pb = fb.pose[id]!;
    pose[id] = {
      position: [
        pa.position[0] + (pb.position[0] - pa.position[0]) * u,
        pa.position[1] + (pb.position[1] - pa.position[1]) * u,
        pa.position[2] + (pb.position[2] - pa.position[2]) * u,
      ],
      rotation: slerpQuat(pa.rotation, pb.rotation, u),
      scale: [
        pa.scale[0] + (pb.scale[0] - pa.scale[0]) * u,
        pa.scale[1] + (pb.scale[1] - pa.scale[1]) * u,
        pa.scale[2] + (pb.scale[2] - pa.scale[2]) * u,
      ],
    };
  }
  return pose;
};

const ensureWindowBoundaryFrames = (
  frames: IkSampledFrame[],
  clip: ClipSpec,
  entries: readonly IkEntry[],
): void => {
  if (clip.duration <= EPS || frames.length < 2) return;
  for (const t of collectBoundaryTimes(clip.duration, entries)) {
    let idx = 0;
    while (idx < frames.length && frames[idx]!.time < t - EPS) idx += 1;
    if (idx === 0 || idx >= frames.length || Math.abs(frames[idx]!.time - t) <= EPS) continue;
    frames.splice(idx, 0, { time: t, pose: lerpPoseAt(frames[idx - 1]!, frames[idx]!, t) });
  }
};

const refineNearExtensionMidpoints = (
  frames: IkSampledFrame[],
  clip: ClipSpec,
  groups: ReadonlyMap<string | null, readonly PreparedConstraintPlan[]>,
  allPlans: readonly PreparedConstraintPlan[],
  rigIndex: RigJointIndex,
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
    const midPose = interpolatePose(fa.pose, fb.pose);
    writeWorldTransforms(rigIndex, midPose, worldBuf);
    if (midpointLockError(lockedPlans, idx, worldBuf) <= REFINE_DRIFT_TOL) {
      idx += 1;
      continue;
    }
    const midFrame: IkSampledFrame = { time: 0.5 * (fa.time + fb.time), pose: midPose };
    writeWorldTransforms(rigIndex, midFrame.pose, worldBuf);
    for (const [parentId, groupPlans] of groups) {
      const activeLocked: ActiveFrameTarget[] = [];
      for (const plan of groupPlans) {
        const aT = plan.targets[idx]!;
        const bT = plan.targets[idx + 1]!;
        if (
          !plan.exactReach ||
          aT.weight === 0 ||
          bT.weight === 0 ||
          aT.groupIndex !== bT.groupIndex
        ) {
          continue;
        }
        const sample = sampleFrameFromPose(midFrame, clip.duration, rigIndex, plan.geo, worldBuf);
        const bounds = reachBoundsForSample(sample, plan.geo, plan.entry.limb.pole);
        activeLocked.push({
          plan,
          sample,
          target: lerpMidVec3(aT.target, bT.target),
          weight: 1,
          minReach: bounds.minReach,
          maxReach: bounds.maxReach,
        });
      }
      solveFrameGroup(midFrame, idx, parentId, activeLocked, rigIndex, worldBuf, lockedJoints);
    }
    frames.splice(idx + 1, 0, midFrame);
    for (const plan of allPlans) {
      const aT = plan.targets[idx]!;
      const bT = plan.targets[idx + 1]!;
      const keepLocked = aT.weight > 0 && bT.weight > 0 && aT.groupIndex === bT.groupIndex;
      (plan.targets as ResolvedFootLockTarget[]).splice(
        idx + 1,
        0,
        keepLocked
          ? { target: lerpMidVec3(aT.target, bT.target), weight: 1, groupIndex: aT.groupIndex }
          : { target: lerpMidVec3(aT.target, bT.target), weight: 0, groupIndex: -1 },
      );
    }
    inserted += 1;
  }
};
const levelEndJointForPlan = (
  frame: IkSampledFrame,
  plan: PreparedConstraintPlan,
  authoredFootWorldQuat: Quat,
  weight: number,
  rigIndex: RigJointIndex,
  worldBuf: Map<string, WorldPose>,
): void => {
  if (!plan.geo.endJoint.channels.includes('rotation')) return;
  writeWorldTransforms(rigIndex, frame.pose, worldBuf);
  const lowerWorld = worldBuf.get(plan.geo.lowerJoint.id);
  if (!lowerWorld) return;
  const targetFootWorld = levelFootWorldQuat(plan.geo, authoredFootWorldQuat);
  blendRotation(
    frame,
    plan.geo.endJoint.id,
    mulQuat(conjugateQuat(lowerWorld.quat), targetFootWorld),
    weight,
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

const checkLimbLimits = (frame: IkSampledFrame, plan: PreparedConstraintPlan, index: number) => {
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
  frame: IkSampledFrame,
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
  const parentPose = plan.geo.upperJoint.parentId
    ? (worldBuf.get(plan.geo.upperJoint.parentId) ?? IDENTITY_WORLD)
    : IDENTITY_WORLD;
  const hipWorldPos = worldBuf.get(plan.geo.upperJoint.id)?.pos ?? sample.hipWorldPos;
  const solved = solveLimbLocalRotations(
    plan.geo,
    parentPose,
    hipWorldPos,
    sample,
    target.target,
    plan.entry.limb.pole,
    plan.prevPoleLocal,
    plan.exactReach ? 1 : 0.97,
  );
  if (!solved) return;
  plan.prevPoleLocal = solved.poleUsedLocal;
  blendRotation(frame, plan.geo.upperJoint.id, solved.upperLocalQuat, weight);
  blendRotation(frame, plan.geo.lowerJoint.id, solved.lowerLocalQuat, weight);
  const indexed = plan.constraint.kind === 'gait' && plan.constraint.bodyId !== undefined;
  if (!plan.exactReach || (!indexed && target.weight === 0)) return;
  markLockedAncestors(plan.geo.endJoint.id, rigIndex, lockedJoints);
  levelEndJointForPlan(
    frame,
    plan,
    sample.authoredFootWorldQuat,
    indexed ? 1 : target.weight,
    rigIndex,
    worldBuf,
  );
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
      const { maxReach } = reachBoundsForSample(sample, plan.geo, plan.entry.limb.pole);
      const [x, y, z] = sub3(sample.hipWorldPos, target);
      const height = Math.sqrt(Math.max(0, maxReach ** 2 - x * x - z * z));
      // Keep a small bend at maximum extension so interpolation stays well conditioned.
      drop = Math.max(drop, y - height + maxReach * 0.015);
    });
  }
  return drop;
};

const solveGroupAtFrame = (
  frame: IkSampledFrame,
  frameIndex: number,
  parentId: string | null,
  groupPlans: readonly PreparedConstraintPlan[],
  rigIndex: RigJointIndex,
  worldBuf: Map<string, WorldPose>,
  lockedJoints: Set<string>,
): void => {
  const activeLocked: ActiveFrameTarget[] = [];
  for (const plan of groupPlans) {
    const target = plan.targets[frameIndex]!;
    if (!plan.exactReach || target.weight === 0) continue;
    const sample = plan.samples[frameIndex]!;
    const bounds = reachBoundsForSample(sample, plan.geo, plan.entry.limb.pole);
    activeLocked.push({
      plan,
      sample,
      target: target.target,
      weight: target.weight,
      minReach: bounds.minReach,
      maxReach: bounds.maxReach,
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
  for (const plan of groupPlans) {
    solvePlanAtFrame(frame, plan, frameIndex, rigIndex, worldBuf, lockedJoints);
  }
};

/**
 * Multi-limb IK pass across all limbs on a clip.
 * Returns the set of joints modified under lock windows so decimation preserves planted precision.
 */
export const applyIkPass = (
  frames: IkSampledFrame[],
  clip: ClipSpec,
  entries: readonly IkEntry[],
  rigIndex: RigJointIndex,
): ReadonlySet<string> => {
  const lockedJoints = new Set<string>();
  if (clip.source && clip.source.kind !== 'flight')
    for (const { joint } of clip.source.loads) markLockedAncestors(joint, rigIndex, lockedJoints);
  if (entries.length === 0 || frames.length === 0) return lockedJoints;
  const worldBuf = new Map<string, WorldPose>();
  const restWorld = computeRestWorld(rigIndex, new Map<string, WorldPose>());
  ensureWindowBoundaryFrames(frames, clip, entries);
  const plans = prepareConstraintPlans(frames, clip, entries, rigIndex, restWorld, worldBuf);
  if (plans.length === 0) return lockedJoints;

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
    writeWorldTransforms(rigIndex, frame.pose, worldBuf);
    for (const [parentId, groupPlans] of groups) {
      const drop = drops.get(parentId)!;
      if (parentId && drop > 0)
        lowerBody(frame, rigIndex.byId.get(parentId)!, drop, worldBuf, rigIndex);
      solveGroupAtFrame(frame, i, parentId, groupPlans, rigIndex, worldBuf, lockedJoints);
    }
  }
  refineNearExtensionMidpoints(frames, clip, groups, plans, rigIndex, worldBuf, lockedJoints);
  return lockedJoints;
};

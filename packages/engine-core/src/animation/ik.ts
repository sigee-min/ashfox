import { add3, cross3, dot3, length3, mul3, normalize3, scale3, sub3 } from '../math/vec3';
import type { Vec3 } from '../model/identity';
import type { ClipSpec, FootLockWindow, IkLimbSpec, Quat, RigJoint } from './contract';
import type { LimbConstraint } from './layers';
import {
  IDENTITY_QUAT,
  conjugateQuat,
  mulQuat,
  quatBetweenVectors,
  quatFromAxisAngle,
  rotateVec3ByQuat,
  slerpQuat,
} from './quat';
import { computeWorldTransforms, type RigJointIndex } from './rigIndex';
import { IDENTITY_WORLD, invertMat3, mulMat3Vec3, type WorldPose } from './worldPose';

const EPS = 1e-6;
const NON_UNIFORM_CURVE_STEPS = 64;
const NON_UNIFORM_BISECT_ITERS = 40;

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

const computeSoftReach = (
  dist: number,
  minReach: number,
  maxReach: number,
  softScale: number,
): { readonly reach: number; readonly clamped: boolean } => {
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
  return normalize3(sub3(fallback, scale3(dir, dot3(fallback, dir))));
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
  const { reach, clamped } = computeSoftReach(
    dist,
    Math.abs(uLen - lLen) + 1e-4,
    uLen + lLen - 1e-4,
    input.softScale ?? 0.97,
  );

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

  return {
    midPos,
    endPos,
    upperDir,
    lowerDir,
    upperDeltaQuat: quatBetweenVectors(restUpper, upperDir) ?? IDENTITY_QUAT,
    lowerDeltaQuat: quatBetweenVectors(restLower, lowerDir) ?? IDENTITY_QUAT,
    softClamped: clamped,
  };
};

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

/** Resolve per-frame ground-clamped, stance-anchored foot-lock targets and window weights. */
export const resolveFootLockTargets = (
  samples: readonly {
    readonly phase: number;
    readonly desiredFootWorldPos: Vec3;
  }[],
  windows: readonly FootLockWindow[],
  groundY: number,
  margin = 0.04,
): readonly { readonly target: Vec3; readonly weight: number }[] => {
  const anchors = new Map<number, Vec3>();
  for (const sample of samples) {
    const active = activeWindowWeight(sample.phase, windows, margin);
    if (active.windowIndex >= 0 && !anchors.has(active.windowIndex)) {
      anchors.set(active.windowIndex, [
        sample.desiredFootWorldPos[0],
        groundY,
        sample.desiredFootWorldPos[2],
      ]);
    }
  }
  return samples.map((sample) => {
    const active = activeWindowWeight(sample.phase, windows, margin);
    const clamped: Vec3 = [
      sample.desiredFootWorldPos[0],
      Math.max(groundY, sample.desiredFootWorldPos[1]),
      sample.desiredFootWorldPos[2],
    ];
    if (active.windowIndex < 0 || active.weight <= 0) return { target: clamped, weight: 0 };
    const anchor = anchors.get(active.windowIndex) ?? clamped;
    const w = active.weight;
    return {
      target: [
        clamped[0] + (anchor[0] - clamped[0]) * w,
        clamped[1] + (groundY - clamped[1]) * w,
        clamped[2] + (anchor[2] - clamped[2]) * w,
      ],
      weight: w,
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

const bisectRoot = (
  fn: (x: number) => number,
  loInit: number,
  hiInit: number,
  fLoInit: number,
): number => {
  let lo = loInit;
  let hi = hiInit;
  let fLo = fLoInit;
  for (let iter = 0; iter < NON_UNIFORM_BISECT_ITERS; iter += 1) {
    const mid = 0.5 * (lo + hi);
    const fMid = fn(mid);
    if (fLo * fMid <= 0) hi = mid;
    else {
      lo = mid;
      fLo = fMid;
    }
  }
  return 0.5 * (lo + hi);
};

/**
 * Global minimizer or maximizer of `||c + diag(a) * d||` over `||d|| = 1` via the
 * Moré-Sorensen trust-region secular equation `(diag(a^2) - lambda I) d = -diag(a) c`.
 */
const solveEllipsoidReachExtremum = (
  c: Vec3,
  a: Vec3,
  mode: 'min' | 'max',
  poleHint: Vec3,
): Vec3 => {
  const h: readonly [number, number, number] = [a[0] * a[0], a[1] * a[1], a[2] * a[2]];
  const b: readonly [number, number, number] = [a[0] * c[0], a[1] * c[1], a[2] * c[2]];
  const hMax = Math.max(h[0], h[1], h[2]);
  const hMin = Math.min(h[0], h[1], h[2]);
  const hBound = mode === 'max' ? hMax : hMin;
  const bNorm = Math.hypot(b[0], b[1], b[2]);
  const tieTol = 1e-12 * Math.max(1, hMax);
  const tied: (0 | 1 | 2)[] = [];
  const other: (0 | 1 | 2)[] = [];
  for (const i of [0, 1, 2] as const) {
    if (Math.abs(h[i] - hBound) <= tieTol) tied.push(i);
    else other.push(i);
  }
  const tiedBNormSq = tied.reduce<number>((sum, i) => sum + b[i] * b[i], 0);
  if (tiedBNormSq <= 1e-24 * Math.max(1, bNorm * bNorm)) {
    const d: [number, number, number] = [0, 0, 0];
    let sumSq = 0;
    for (const i of other) {
      d[i] = -b[i] / (h[i] - hBound);
      sumSq += d[i] * d[i];
    }
    if (sumSq <= 1 + 1e-12) {
      let pick = tied[0]!;
      for (const i of tied) {
        if (Math.abs(poleHint[i]) > Math.abs(poleHint[pick])) pick = i;
      }
      const sign = poleHint[pick] >= 0 ? 1 : -1;
      d[pick] = sign * Math.sqrt(Math.max(0, 1 - sumSq));
      return normalize3(d);
    }
  }
  const normSqAt = (lam: number): number => {
    const d0 = b[0] / (h[0] - lam);
    const d1 = b[1] / (h[1] - lam);
    const d2 = b[2] / (h[2] - lam);
    return d0 * d0 + d1 * d1 + d2 * d2;
  };
  const stepBound = Math.max(bNorm, 1e-9);
  const minDelta = 1e-15 * Math.max(1, hMax);
  let lo: number;
  let hi: number;
  if (mode === 'max') {
    hi = hMax + stepBound;
    let delta = stepBound;
    for (let i = 0; i < 80 && normSqAt(hMax + delta) < 1 && delta > minDelta; i += 1) delta *= 0.5;
    lo = hMax + delta;
  } else {
    lo = hMin - stepBound;
    let delta = stepBound;
    for (let i = 0; i < 80 && normSqAt(hMin - delta) < 1 && delta > minDelta; i += 1) delta *= 0.5;
    hi = hMin - delta;
  }
  for (let iter = 0; iter < 60; iter += 1) {
    const mid = 0.5 * (lo + hi);
    const above = normSqAt(mid) > 1;
    if (mode === 'max') {
      if (above) lo = mid;
      else hi = mid;
    } else if (above) hi = mid;
    else lo = mid;
  }
  const lam = 0.5 * (lo + hi);
  return normalize3([-b[0] / (h[0] - lam), -b[1] / (h[1] - lam), -b[2] / (h[2] - lam)]);
};

const slerpUnitDir = (from: Vec3, to: Vec3, s: number, fallbackAxis: Vec3): Vec3 => {
  const cosA = clampCos(dot3(from, to));
  if (cosA > 1 - 1e-12) return from;
  if (cosA < -1 + 1e-6) {
    const mid = orthogonalPole(from, fallbackAxis);
    const ang = s * Math.PI;
    return add3(scale3(from, Math.cos(ang)), scale3(mid, Math.sin(ang)));
  }
  const theta = Math.acos(cosA);
  const sinT = Math.sin(theta);
  return normalize3(
    add3(scale3(from, Math.sin((1 - s) * theta) / sinT), scale3(to, Math.sin(s * theta) / sinT)),
  );
};

const solveLowerDirectionForReach = (
  lowerDirAt: (theta: number) => Vec3,
  reachLenFor: (dir: Vec3) => number,
  dMin: Vec3,
  dMax: Vec3,
  dist: number,
  softScale: number,
  fallbackAxis: Vec3,
): Vec3 => {
  const globalMin = reachLenFor(dMin);
  const globalMax = reachLenFor(dMax);
  if (globalMax - globalMin <= 2e-4) return dMax;
  const { reach } = computeSoftReach(dist, globalMin + 1e-4, globalMax - 1e-4, softScale);
  const step = Math.PI / NON_UNIFORM_CURVE_STEPS;
  const lens = Array.from({ length: NON_UNIFORM_CURVE_STEPS + 1 }, (_, k) =>
    reachLenFor(lowerDirAt(k * step)),
  );
  let planeMin = lens[0]!;
  let planeMax = lens[0]!;
  let planeMinIdx = 0;
  let planeMaxIdx = 0;
  for (let k = 1; k <= NON_UNIFORM_CURVE_STEPS; k += 1) {
    if (lens[k]! < planeMin) {
      planeMin = lens[k]!;
      planeMinIdx = k;
    }
    if (lens[k]! > planeMax) {
      planeMax = lens[k]!;
      planeMaxIdx = k;
    }
  }
  const bracket = lens.findIndex(
    (v, k) => k < NON_UNIFORM_CURVE_STEPS && (v - reach) * (lens[k + 1]! - reach) <= 0,
  );
  if (bracket >= 0) {
    const theta = bisectRoot(
      (t) => reachLenFor(lowerDirAt(t)) - reach,
      bracket * step,
      (bracket + 1) * step,
      lens[bracket]! - reach,
    );
    return lowerDirAt(theta);
  }
  const fromDir =
    reach > planeMax ? lowerDirAt(planeMaxIdx * step) : lowerDirAt(planeMinIdx * step);
  const toDir = reach > planeMax ? dMax : dMin;
  const f0 = reachLenFor(fromDir) - reach;
  const f1 = reachLenFor(toDir) - reach;
  if (f0 * f1 > 0) return toDir;
  const s = bisectRoot(
    (u) => reachLenFor(slerpUnitDir(fromDir, toDir, u, fallbackAxis)) - reach,
    0,
    1,
    f0,
  );
  return slerpUnitDir(fromDir, toDir, s, fallbackAxis);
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

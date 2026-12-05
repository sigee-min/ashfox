import { add3, dot3, length3, normalize3, scale3, sub3 } from '../math/vec3';
import type { Vec3 } from '../model/identity';
import type { Quat } from './contract';
import {
  IDENTITY_QUAT,
  conjugateQuat,
  mulQuat,
  normalizeQuat,
  quatBetweenVectors,
  rotateVec3ByQuat,
} from './quat';

const EPS = 1e-6;

/** Input parameters for analytical 2-bone arm IK in world space. */
export interface ArmTwoBoneIkInput {
  readonly shoulderPos: Vec3;
  readonly elbowPos: Vec3;
  readonly effectorPos: Vec3;
  readonly targetPos: Vec3;
  readonly poleDir: Vec3;
  readonly minReachScale?: number;
  readonly maxReachScale?: number;
}

/** Analytical 2-bone arm IK solution in world space. */
export interface ArmTwoBoneIkResult {
  readonly midPos: Vec3;
  readonly endPos: Vec3;
  readonly upperLen: number;
  readonly lowerLen: number;
  readonly upperDeltaWorldQuat: Quat;
  readonly lowerDeltaWorldQuat: Quat;
  readonly reached: boolean;
  readonly errorMeters: number;
}

const clampUnit = (v: number): number => Math.max(-1, Math.min(1, v));

const projectPoleDir = (aimDir: Vec3, poleDir: Vec3): Vec3 => {
  const perp = sub3(poleDir, scale3(aimDir, dot3(poleDir, aimDir)));
  if (length3(perp) > 1e-4) return normalize3(perp);
  const fallback: Vec3 = Math.abs(aimDir[2]) < 0.9 ? [0, -0.5, 0.866] : [1, -0.5, 0];
  return normalize3(sub3(fallback, scale3(aimDir, dot3(fallback, aimDir))));
};

/**
 * Compute world-space analytical 2-bone arm IK using Law of Cosines and a pole hint.
 * Preserves segment lengths and brings `effectorPos` to `targetPos` whenever within arm reach.
 */
export const solveArmTwoBoneIk = (input: ArmTwoBoneIkInput): ArmTwoBoneIkResult => {
  const upperVec = sub3(input.elbowPos, input.shoulderPos);
  const lowerVec = sub3(input.effectorPos, input.elbowPos);
  const upperLen = Math.max(1e-4, length3(upperVec));
  const lowerLen = Math.max(1e-4, length3(lowerVec));
  const targetDelta = sub3(input.targetPos, input.shoulderPos);
  const dist = length3(targetDelta);
  const aimDir = dist > EPS ? scale3(targetDelta, 1 / dist) : normalize3(upperVec, EPS, [0, -1, 0]);
  const minReach = Math.max(1e-4, Math.abs(upperLen - lowerLen) + (input.minReachScale ?? 1e-4));
  const maxReach = Math.max(minReach, (upperLen + lowerLen) * (input.maxReachScale ?? 0.999));
  const reach = Math.max(minReach, Math.min(maxReach, dist));

  const cosAlpha = clampUnit(
    (upperLen * upperLen + reach * reach - lowerLen * lowerLen) / (2 * upperLen * reach),
  );
  const sinAlpha = Math.sqrt(Math.max(0, 1 - cosAlpha * cosAlpha));
  const pole = projectPoleDir(aimDir, input.poleDir);
  const midPos = add3(
    input.shoulderPos,
    add3(scale3(aimDir, upperLen * cosAlpha), scale3(pole, upperLen * sinAlpha)),
  );
  const endPos = add3(input.shoulderPos, scale3(aimDir, reach));

  const upperDeltaWorldQuat = quatBetweenVectors(
    normalize3(upperVec, EPS, [0, -1, 0]),
    normalize3(sub3(midPos, input.shoulderPos), EPS, aimDir),
  );
  const rotatedLower = rotateVec3ByQuat(lowerVec, upperDeltaWorldQuat);
  const lowerDeltaWorldQuat = quatBetweenVectors(
    normalize3(rotatedLower, EPS, aimDir),
    normalize3(sub3(endPos, midPos), EPS, aimDir),
  );
  const errorMeters = length3(sub3(input.targetPos, endPos));

  return {
    midPos,
    endPos,
    upperLen,
    lowerLen,
    upperDeltaWorldQuat: normalizeQuat(upperDeltaWorldQuat ?? IDENTITY_QUAT),
    lowerDeltaWorldQuat: normalizeQuat(lowerDeltaWorldQuat ?? IDENTITY_QUAT),
    reached: dist >= minReach && dist <= maxReach,
    errorMeters,
  };
};

/** Pose quaternions (parent-world, current upper world, current lower world) for 2-bone arm IK. */
export interface ArmChainWorldQuats {
  readonly parentWorldQuat: Quat;
  readonly upperWorldQuat: Quat;
  readonly lowerWorldQuat: Quat;
}

/** Local-space upper and lower bone quaternions produced by analytical 2-bone arm IK. */
export interface ArmChainLocalIkResult {
  readonly ik: ArmTwoBoneIkResult;
  readonly upperLocalQuat: Quat;
  readonly lowerLocalQuat: Quat;
}

/**
 * Solve 2-bone arm IK and convert world-space deltas into parent-local bone quaternions
 * ready to write onto upper arm (`left_arm`/`right_arm`) and forearm joints.
 */
export const solveArmChainLocalIk = (
  input: ArmTwoBoneIkInput,
  quats: ArmChainWorldQuats,
): ArmChainLocalIkResult => {
  const ik = solveArmTwoBoneIk(input);
  const nextUpperWorld = normalizeQuat(mulQuat(ik.upperDeltaWorldQuat, quats.upperWorldQuat));
  const upperAfterLower = mulQuat(ik.upperDeltaWorldQuat, quats.lowerWorldQuat);
  const nextLowerWorld = normalizeQuat(mulQuat(ik.lowerDeltaWorldQuat, upperAfterLower));
  return {
    ik,
    upperLocalQuat: normalizeQuat(mulQuat(conjugateQuat(quats.parentWorldQuat), nextUpperWorld)),
    lowerLocalQuat: normalizeQuat(mulQuat(conjugateQuat(nextUpperWorld), nextLowerWorld)),
  };
};

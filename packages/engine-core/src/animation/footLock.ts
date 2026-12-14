import { add3, length3, normalize3, scale3, sub3 } from '../math/vec3';
import type { Vec3 } from '../model/identity';
import type { FootLockWindow, Quat } from './contract';
import { clampCos, computeSoftReach, orthogonalPole } from './ellipsoidReach';
import { IDENTITY_QUAT, quatBetweenVectors } from './quat';

export const EPS = 1e-6;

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

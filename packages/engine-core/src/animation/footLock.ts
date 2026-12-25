import { add3, length3, normalize3, scale3, sub3 } from '../math/vec3';
import type { Vec3 } from '../model/identity';
import type { FootLockWindow, Quat } from './contract';
import { clampCos, computeSoftReach, orthogonalPole } from './ellipsoidReach';
import { IDENTITY_QUAT, quatBetweenVectors } from './quat';

export const EPS = 1e-6;

/** Fail-closed error carrying diagnostic side, sample and residual context. */
export class IkConstraintError extends Error {
  readonly code: string;
  readonly side: string;
  readonly sample: number;
  readonly residual: number;

  constructor(code: string, side: string, sample: number, residual: number, message: string) {
    super(message);
    this.name = 'IkConstraintError';
    this.code = code;
    this.side = side;
    this.sample = sample;
    this.residual = residual;
  }
}

interface TwoBoneIkInput {
  readonly rootPos: Vec3;
  readonly targetPos: Vec3;
  readonly poleDir: Vec3;
  readonly fallbackPole?: Vec3;
  readonly upperLen: number;
  readonly lowerLen: number;
  readonly restUpperDir?: Vec3;
  readonly restLowerDir?: Vec3;
  readonly softScale?: number;
  readonly side?: string;
}

interface TwoBoneIkResult {
  readonly midPos: Vec3;
  readonly endPos: Vec3;
  readonly upperDir: Vec3;
  readonly lowerDir: Vec3;
  readonly upperDeltaQuat: Quat;
  readonly lowerDeltaQuat: Quat;
  readonly softClamped: boolean;
  readonly poleUsed: Vec3;
}

const isFiniteVec3 = (v: Vec3): boolean =>
  Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]);

/**
 * Deterministic 2-bone analytical Law-of-Cosines IK with pole projection and optional Soft-IK.
 * Defaults to exact reach (`softScale = 1`) so locked contacts incur zero pull-back drift.
 */
export const solveTwoBoneIk = (input: TwoBoneIkInput): TwoBoneIkResult => {
  if (!isFiniteVec3(input.poleDir) || length3(input.poleDir) <= EPS) {
    const side = input.side ?? 'limb';
    throw new IkConstraintError(
      'asset.invalid-ik-pole',
      side,
      -1,
      0,
      `IK invalid pole (${side}): pole vector must be finite and non-zero.`,
    );
  }
  const uLen = Math.max(1e-4, input.upperLen);
  const lLen = Math.max(1e-4, input.lowerLen);
  const delta = sub3(input.targetPos, input.rootPos);
  const dist = length3(delta);
  const aimDir =
    dist > EPS ? scale3(delta, 1 / dist) : normalize3(input.restUpperDir ?? [0, -1, 0]);
  const softScale = input.softScale ?? 1;
  const { reach, clamped } = computeSoftReach(dist, Math.abs(uLen - lLen), uLen + lLen, softScale);
  const safeReach = Math.max(EPS, reach);
  const cosAlpha = clampCos(
    (uLen * uLen + safeReach * safeReach - lLen * lLen) / (2 * uLen * safeReach),
  );
  const sinAlpha = Math.sqrt(Math.max(0, 1 - cosAlpha * cosAlpha));
  const pole = orthogonalPole(aimDir, input.poleDir, input.fallbackPole);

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
    poleUsed: pole,
  };
};

// Exponential of constant local translation and yaw. Negative time is the inverse.
export const travelPoint = (
  [x, y, z]: Vec3,
  [dx, , dz]: Vec3,
  yawRate: number,
  t: number,
): Vec3 => {
  const theta = yawRate * t;
  const c = Math.cos(theta),
    sin = Math.sin(theta);
  const a = yawRate === 0 ? t : sin / yawRate;
  const b = yawRate === 0 ? 0 : (2 * Math.sin(theta / 2) ** 2) / yawRate;
  return [c * x + sin * z + dx * a + dz * b, y, c * z - sin * x + dz * a - dx * b];
};

interface FootLockResolveOptions {
  readonly yawRate?: number;
  readonly soleOffsetY?: number;
  readonly loop?: boolean;
  readonly side?: string;
  readonly limbId?: string;
  readonly duration?: number;
  readonly groundVelocity?: Vec3;
}

export interface ResolvedFootLockTarget {
  readonly target: Vec3;
  readonly weight: number;
  readonly groupIndex: number;
}

/** Validate foot-lock windows strictly inside `[0, 1]` with `start <= end`. */
const validateFootLockWindows = (
  windows: readonly FootLockWindow[],
  side: string,
  limbId: string,
): void => {
  for (let i = 0; i < windows.length; i += 1) {
    const w = windows[i]!;
    if (!Number.isFinite(w.start) || !Number.isFinite(w.end)) {
      throw new IkConstraintError(
        'asset.invalid-ik-lock',
        side,
        i,
        NaN,
        `IK invalid lock (${side}, limb=${limbId}, sample=${i}): non-finite window [${w.start}, ${w.end}].`,
      );
    }
    if (w.start < -EPS || w.end > 1 + EPS || w.start > w.end + EPS) {
      const residual = w.start < 0 ? -w.start : w.end > 1 ? w.end - 1 : w.start - w.end;
      throw new IkConstraintError(
        'asset.invalid-ik-lock',
        side,
        i,
        residual,
        `IK invalid lock (${side}, limb=${limbId}, sample=${i}): window [${w.start.toFixed(4)}, ${w.end.toFixed(4)}] violates 0 <= start <= end <= 1 (residual=${residual.toFixed(4)}).`,
      );
    }
  }
};

interface FootLockWindowMeta {
  readonly groups: readonly number[];
  readonly wrappedHead: readonly boolean[];
}

/**
 * Group windows so a loop-seam wrap (`end == 1` paired with `start == 0`) shares one anchor,
 * and mark head windows so cycle `k+1` pairs cleanly with the tail of cycle `k`.
 */
export const classifyFootLockWindows = (
  windows: readonly FootLockWindow[],
  loop: boolean,
): FootLockWindowMeta => {
  const groups = windows.map((_, i) => i);
  const wrappedHead = windows.map(() => false);
  if (!loop || windows.length < 2) return { groups, wrappedHead };
  let headIdx = -1;
  let tailIdx = -1;
  for (let i = 0; i < windows.length; i += 1) {
    const w = windows[i]!;
    if (headIdx < 0 && w.start <= EPS && w.end < 1 - EPS) headIdx = i;
    if (tailIdx < 0 && w.end >= 1 - EPS && w.start > EPS) tailIdx = i;
  }
  if (headIdx >= 0 && tailIdx >= 0 && headIdx !== tailIdx) {
    const merged = Math.min(headIdx, tailIdx);
    groups[headIdx] = merged;
    groups[tailIdx] = merged;
    wrappedHead[headIdx] = true;
  }
  return { groups, wrappedHead };
};

export const activeFootLockWindow = (
  phase: number,
  windows: readonly FootLockWindow[],
  meta: FootLockWindowMeta,
): {
  readonly index: number;
  readonly group: number;
  readonly cycleOffset: number;
} => {
  for (let i = 0; i < windows.length; i += 1) {
    const w = windows[i]!;
    if (phase >= w.start - EPS && phase <= w.end + EPS) {
      return { index: i, group: meta.groups[i]!, cycleOffset: meta.wrappedHead[i] ? 1 : 0 };
    }
  }
  return { index: -1, group: -1, cycleOffset: 0 };
};

/**
 * Resolve per-frame foot-lock targets in rig space with bind-derived `soleOffsetY`.
 * For traveling treadmill loops with `groundVelocity = D / T`, the anchor is stored in
 * the fixed ground frame (`local + (k + p) * D`) and projected back as `anchor - (k + p) * D`.
 * Inside a declared window weight is 1 (hard pin); during flight weight is 0 (unpinned).
 */
export const resolveFootLockTargets = (
  samples: readonly {
    readonly phase: number;
    readonly desiredFootWorldPos: Vec3;
  }[],
  windows: readonly FootLockWindow[],
  groundY: number,
  options: FootLockResolveOptions = {},
): readonly ResolvedFootLockTarget[] => {
  const soleOffsetY = options.soleOffsetY ?? 0;
  const loop = options.loop ?? false;
  const side = options.side ?? 'limb';
  const limbId = options.limbId ?? side;
  const duration = options.duration ?? 1;
  const vel = options.groundVelocity ?? ([0, 0, 0] as Vec3);
  validateFootLockWindows(windows, side, limbId);
  const meta = classifyFootLockWindows(windows, loop);
  const anchorY = groundY + soleOffsetY;
  const anchors = new Map<number, Vec3>();
  for (const sample of samples) {
    const hit = activeFootLockWindow(sample.phase, windows, meta);
    if (hit.group >= 0 && !anchors.has(hit.group)) {
      const travelT = (hit.cycleOffset + sample.phase) * duration;
      const [x, , z] = travelPoint(sample.desiredFootWorldPos, vel, options.yawRate ?? 0, travelT);
      anchors.set(hit.group, [x, anchorY, z]);
    }
  }
  return samples.map((sample) => {
    const hit = activeFootLockWindow(sample.phase, windows, meta);
    if (hit.group < 0) {
      return { target: sample.desiredFootWorldPos, weight: 0, groupIndex: -1 };
    }
    const anchor = anchors.get(hit.group)!;
    const travelT = (hit.cycleOffset + sample.phase) * duration;
    return {
      target: travelPoint(anchor, vel, options.yawRate ?? 0, -travelT),
      weight: 1,
      groupIndex: hit.group,
    };
  });
};

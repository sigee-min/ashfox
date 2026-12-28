import { add3, length3, normalize3, scale3, sub3 } from '../math/vec3';
import type { Vec3 } from '../model/identity';
import type { BakedClip, FootLockWindow, IkLimbSpec, Quat, RigJoint } from './contract';
import { clampCos, computeSoftReach, orthogonalPole } from './ellipsoidReach';
import { prepareBakedChannels } from './numericChannel';
import { IDENTITY_QUAT, quatBetweenVectors } from './quat';
import { buildRigJointIndex, computeRestWorldTransforms, type RigJointIndex } from './rigIndex';
import { prepareBakedWorldSampler, type BakedWorldSampler, type WorldPose } from './worldPose';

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
const classifyFootLockWindows = (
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

const activeFootLockWindow = (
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
      return {
        index: i,
        group: meta.groups[i]!,
        cycleOffset: meta.wrappedHead[i] ? 1 : 0,
      };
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

/** Max planted foot drift & penetration on serialized IK lock windows (units). */
const MAX_LOCK_DRIFT_U = 0.0005;
const MAX_LOCK_PENETRATION_U = 0.0005;

export interface FootLockGateSpec {
  readonly limbId: string;
  readonly side: string;
  readonly endEffectorId: string;
  readonly groundY: number;
  readonly soleOffsetY: number;
  readonly windows: readonly FootLockWindow[];
  readonly yawRate?: number;
  readonly groundVelocity?: readonly [number, number, number];
}

export const buildFootLockGateSpecs = (
  rigIndex: RigJointIndex,
  entries: readonly {
    readonly limb: IkLimbSpec;
    readonly constraints: readonly {
      readonly kind: 'gait' | 'explicit';
      readonly windows: readonly FootLockWindow[];
      readonly groundVelocity?: Vec3;
      readonly yawRate?: number;
    }[];
  }[],
  restWorld: ReadonlyMap<string, WorldPose> = computeRestWorldTransforms(rigIndex),
): readonly FootLockGateSpec[] => {
  const specs: FootLockGateSpec[] = [];
  for (const { limb, constraints } of entries) {
    const constraint = constraints.at(-1);
    if (!constraint || constraint.windows.length === 0) continue;
    const endJoint = rigIndex.byId.get(limb.endEffectorId);
    const upperJoint = rigIndex.byId.get(limb.chain[0]);
    const groundY = limb.ground ?? 0;
    const restEndY = restWorld.get(limb.endEffectorId)?.pos[1] ?? groundY;
    specs.push({
      limbId: limb.id,
      side: endJoint?.side ?? upperJoint?.side ?? limb.id,
      endEffectorId: limb.endEffectorId,
      groundY,
      soleOffsetY: restEndY - groundY,
      windows: constraint.windows,
      yawRate: constraint.kind === 'gait' ? constraint.yawRate : limb.yawRate,
      ...(constraint.groundVelocity ? { groundVelocity: constraint.groundVelocity } : {}),
    });
  }
  return specs;
};

const collectLockSampleTimes = (clip: BakedClip): readonly number[] => {
  const times = new Set<number>([0, clip.duration]);
  for (let s = 0; s <= 64; s += 1) {
    times.add((s / 64) * clip.duration);
  }
  for (const ch of clip.channels) {
    for (let i = 0; i < ch.keys.length; i += 1) {
      const t = ch.keys[i]!.time;
      times.add(t);
      if (i + 1 < ch.keys.length) {
        times.add(0.5 * (t + ch.keys[i + 1]!.time));
      }
    }
  }
  return [...times].sort((a, b) => a - b);
};

const checkSingleFootLockSpec = (
  clip: BakedClip,
  spec: FootLockGateSpec,
  times: readonly number[],
  sampleWorld: BakedWorldSampler,
  restWorld: ReadonlyMap<string, WorldPose>,
  loop: boolean,
  failures: string[],
): void => {
  if (spec.windows.length === 0) return;
  const meta = classifyFootLockWindows(spec.windows, loop);
  const vel = spec.groundVelocity ?? ([0, 0, 0] as const);
  const anchors = new Map<number, readonly [number, number, number]>();
  const expectedY = spec.groundY + spec.soleOffsetY;
  let worstDrift = 0;
  let worstDriftT = 0;
  let worstPen = 0;
  let worstPenT = 0;
  for (const t of times) {
    const phase = t / clip.duration;
    const hit = activeFootLockWindow(phase, spec.windows, meta);
    if (hit.group < 0) continue;
    const endPos = sampleWorld(t, [spec.endEffectorId]).get(spec.endEffectorId)?.pos;
    if (!endPos) continue;
    const travelT = (hit.cycleOffset + phase) * clip.duration;
    const [groundX, , groundZ] = travelPoint(endPos, vel, spec.yawRate ?? 0, travelT);
    let anchor = anchors.get(hit.group);
    if (!anchor) {
      anchor = [groundX, expectedY, groundZ];
      anchors.set(hit.group, anchor);
    }
    const drift = Math.hypot(groundX - anchor[0], endPos[1] - anchor[1], groundZ - anchor[2]);
    if (drift > worstDrift) [worstDrift, worstDriftT] = [drift, t];
    const pen = expectedY - endPos[1];
    if (pen > worstPen) [worstPen, worstPenT] = [pen, t];
  }
  if (worstDrift > MAX_LOCK_DRIFT_U) {
    failures.push(
      `foot_lock_drift(${clip.name}, ${spec.side}, limb=${spec.limbId}, sample=${worstDriftT.toFixed(4)}s): residual=${worstDrift.toFixed(5)}u (> ${MAX_LOCK_DRIFT_U}u)`,
    );
  }
  if (worstPen > MAX_LOCK_PENETRATION_U) {
    const restY = restWorld.get(spec.endEffectorId)?.pos[1] ?? expectedY;
    failures.push(
      `foot_lock_penetration(${clip.name}, ${spec.side}, limb=${spec.limbId}, sample=${worstPenT.toFixed(4)}s): residual=${worstPen.toFixed(5)}u (expectedY=${expectedY.toFixed(4)}u, restY=${restY.toFixed(4)}u)`,
    );
  }
};

/**
 * Re-verify planted sole drift and penetration on final decimated/retargeted transforms
 * at keys, between keys and across the loop seam.
 */
export const evaluateFootLockGates = (
  clip: BakedClip,
  joints: readonly RigJoint[],
  specs: readonly FootLockGateSpec[],
  samplers = prepareBakedChannels(clip.channels),
): readonly string[] => {
  if (specs.length === 0 || clip.duration <= EPS) return [];
  const failures: string[] = [];
  const sampleWorld = prepareBakedWorldSampler(joints, clip.channels, samplers);
  const times = collectLockSampleTimes(clip);
  const loop = clip.loop === 'loop';
  const restWorld: Map<string, WorldPose> = computeRestWorldTransforms(buildRigJointIndex(joints));
  for (const spec of specs) {
    checkSingleFootLockSpec(clip, spec, times, sampleWorld, restWorld, loop, failures);
  }
  return failures;
};

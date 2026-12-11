import { smoothstep01 } from '@ashfox/internal-contracts';
import type {
  CombatOps,
  HitstopOp,
  JointChannelKind,
  Quat,
  RecoilOp,
  SmearOp,
  SquashOp,
} from './contract';
import type { Vec3 } from '../model/identity';
import { IDENTITY_QUAT, mulQuat, quatFromEulerXyzDeg } from './quat';

const EPS = 1e-6;

interface SquashResult {
  readonly scale: Vec3;
  readonly yCompensation: number;
  readonly volume: number;
}

/**
 * Compute volume-preserving squash/stretch `(1/sqrt(s), s, 1/sqrt(s))`
 * plus ground-contact Y compensation when compressing along Y.
 */
export const computeVolumePreservingSquash = (
  axis: 'x' | 'y' | 'z',
  amount: number,
  pivotHeight = 0,
): SquashResult => {
  const s = Math.max(0.25, 1 + amount);
  const invSqrt = 1 / Math.sqrt(s);
  const scale: Vec3 =
    axis === 'x'
      ? [s, invSqrt, invSqrt]
      : axis === 'y'
        ? [invSqrt, s, invSqrt]
        : [invSqrt, invSqrt, s];
  const yCompensation = axis === 'y' ? (s - 1) * pivotHeight : 0;
  return {
    scale,
    yCompensation,
    volume: scale[0] * scale[1] * scale[2],
  };
};

interface HitstopTimeResult {
  readonly evalTime: number;
  readonly frozen: boolean;
  readonly shakeOffset: Vec3;
  /** Joint the shake lands on; absent means the rig's root/pelvis-role joints. */
  readonly shakeJointId?: string;
}

/** Inclusive freeze window `[from, to]` of a hitstop, or null when its hold is empty. */
const hitstopWindow = (op: HitstopOp): { readonly from: number; readonly to: number } | null =>
  op.hold > EPS ? { from: op.at - EPS, to: op.at + op.hold + EPS } : null;

/** Shake tick index (0..6) of `time` inside a hitstop's freeze window, or null outside it. */
const hitstopTick = (op: HitstopOp, time: number): number | null => {
  const window = hitstopWindow(op);
  if (!window || time < window.from || time > window.to) return null;
  return Math.floor(((time - op.at) / op.hold) * 6);
};

/** Remap clip time through hitstop freeze windows and compute deterministic micro-shake. */
export const evaluateHitstop = (
  hitstops: readonly HitstopOp[] | undefined,
  time: number,
): HitstopTimeResult => {
  if (!hitstops || hitstops.length === 0) {
    return { evalTime: time, frozen: false, shakeOffset: [0, 0, 0] };
  }
  for (const op of hitstops) {
    const tick = hitstopTick(op, time);
    if (tick === null) continue;
    const sign = tick % 2 === 0 ? 1 : -1;
    const amp = op.shake;
    const shakeOffset: Vec3 = [sign * amp, -sign * amp * 0.6, sign * amp * 0.4];
    return {
      evalTime: op.at,
      frozen: true,
      shakeOffset,
      ...(op.jointId ? { shakeJointId: op.jointId } : {}),
    };
  }
  return { evalTime: time, frozen: false, shakeOffset: [0, 0, 0] };
};

/** Inclusive activity window `[from, to]` of a smear. */
const smearWindow = (op: SmearOp): { readonly from: number; readonly to: number } => ({
  from: op.start - EPS,
  to: op.end + EPS,
});

/**
 * A combat-operator discontinuity: `nominalTime` locates it, and `isAfter` is the
 * evaluator's own side test, true once a sample at `time` reads the post-transition value.
 * Without `jointId`/`shakeTarget` it touches every channel of every joint.
 */
export interface CombatTransition {
  readonly nominalTime: number;
  readonly isAfter: (time: number) => boolean;
  readonly jointId?: string;
  readonly property?: JointChannelKind;
  readonly shakeTarget?: boolean;
}

const smearTransitions = (op: SmearOp): readonly CombatTransition[] => {
  const window = smearWindow(op);
  const target = { jointId: op.jointId, property: 'scale' } as const;
  return [
    { nominalTime: op.start, isAfter: (t) => t >= window.from, ...target },
    { nominalTime: op.end, isAfter: (t) => t > window.to, ...target },
  ];
};

const hitstopTransitions = (op: HitstopOp): readonly CombatTransition[] => {
  const window = hitstopWindow(op);
  if (!window) return [];
  const shake = op.jointId
    ? ({ jointId: op.jointId, property: 'position' } as const)
    : ({ shakeTarget: true, property: 'position' } as const);
  const transitions: CombatTransition[] = [
    { nominalTime: op.at, isAfter: (t) => t >= window.from, ...shake },
  ];
  for (let k = 1; k <= 6; k += 1) {
    transitions.push({
      nominalTime: op.at + (k / 6) * op.hold,
      isAfter: (t) => t > window.to || (hitstopTick(op, t) ?? -1) >= k,
      ...shake,
    });
  }
  transitions.push({
    nominalTime: op.at + op.hold,
    isAfter: (t) => t > window.to,
  });
  return transitions;
};

/**
 * Every STEP-like discontinuity of the combat operators (smear on/off, hitstop shake ticks,
 * hitstop release), each carrying the evaluator's own side test so the bake schedule samples
 * exactly the first post-transition instant.
 */
export const collectCombatTransitions = (
  ops: CombatOps | undefined,
): readonly CombatTransition[] => {
  if (!ops) return [];
  return [
    ...(ops.smears ?? []).flatMap(smearTransitions),
    ...(ops.hitstops ?? []).flatMap(hitstopTransitions),
  ];
};

const evaluateSquashEnvelope = (op: SquashOp, time: number): { readonly amount: number } => {
  const halfDur = 0.5 * Math.max(0.04, op.duration ?? 0.16);
  const dt = Math.abs(time - op.at);
  if (dt >= halfDur) return { amount: 0 };
  const u = 1 - dt / halfDur;
  return { amount: op.amount * smoothstep01(u) };
};

const evaluateSmearScale = (op: SmearOp, time: number): Vec3 | null => {
  const window = smearWindow(op);
  if (time < window.from || time > window.to) return null;
  const s = Math.max(0.25, op.stretch);
  const inv = 1 / Math.sqrt(s);
  const axis = op.axis ?? 'y';
  if (axis === 'x') return [s, inv, inv];
  if (axis === 'z') return [inv, inv, s];
  return [inv, s, inv];
};

const evaluateRecoilDelta = (op: RecoilOp, time: number): Quat => {
  const dt = time - op.at;
  const decay = Math.max(0.02, op.decay);
  if (dt < 0 || dt > decay * 4) return IDENTITY_QUAT;
  const u = dt / decay;
  const envelope = Math.exp(-3.2 * u) * Math.min(1, u * 6) * Math.cos(u * Math.PI * 1.5);
  return quatFromEulerXyzDeg([
    op.impulseDeg[0] * envelope,
    op.impulseDeg[1] * envelope,
    op.impulseDeg[2] * envelope,
  ]);
};

interface CombatJointModifiers {
  readonly positionOffset: Vec3;
  readonly rotationDelta: Quat;
  readonly scaleMultiplier: Vec3;
}

const mulVec = (a: Vec3, b: Vec3): Vec3 => [a[0] * b[0], a[1] * b[1], a[2] * b[2]];

const applySquashList = (
  squashes: readonly SquashOp[] | undefined,
  jointId: string,
  time: number,
): { readonly posOffset: Vec3; readonly scaleMult: Vec3 } => {
  let yOff = 0;
  let scaleMult: Vec3 = [1, 1, 1];
  for (const sq of squashes ?? []) {
    if (sq.jointId !== jointId) continue;
    const { amount } = evaluateSquashEnvelope(sq, time);
    if (Math.abs(amount) <= EPS) continue;
    const res = computeVolumePreservingSquash(sq.axis, amount, sq.pivotHeight ?? 0);
    scaleMult = mulVec(scaleMult, res.scale);
    yOff += res.yCompensation;
  }
  return { posOffset: [0, yOff, 0], scaleMult };
};

const applySmearList = (
  smears: readonly SmearOp[] | undefined,
  jointId: string,
  time: number,
  initial: Vec3,
): Vec3 => {
  let scaleMult = initial;
  for (const sm of smears ?? []) {
    if (sm.jointId !== jointId) continue;
    const smScale = evaluateSmearScale(sm, time);
    if (smScale) scaleMult = mulVec(scaleMult, smScale);
  }
  return scaleMult;
};

const applyRecoilList = (
  recoils: readonly RecoilOp[] | undefined,
  jointId: string,
  time: number,
): Quat => {
  let rotDelta = IDENTITY_QUAT;
  for (const rc of recoils ?? []) {
    if (rc.jointId === jointId) rotDelta = mulQuat(rotDelta, evaluateRecoilDelta(rc, time));
  }
  return rotDelta;
};

/** Evaluate all active CombatOps (squash, smear, recoil) for a joint at time t. */
export const evaluateCombatForJoint = (
  ops: CombatOps | undefined,
  jointId: string,
  time: number,
): CombatJointModifiers => {
  if (!ops) {
    return {
      positionOffset: [0, 0, 0],
      rotationDelta: IDENTITY_QUAT,
      scaleMultiplier: [1, 1, 1],
    };
  }
  const sq = applySquashList(ops.squashes, jointId, time);
  const scaleMultiplier = applySmearList(ops.smears, jointId, time, sq.scaleMult);
  const rotationDelta = applyRecoilList(ops.recoils, jointId, time);
  return { positionOffset: sq.posOffset, rotationDelta, scaleMultiplier };
};

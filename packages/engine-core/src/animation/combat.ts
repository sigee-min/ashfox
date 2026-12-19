import { smoothstep01 } from '@ashfox/internal-contracts';
import type { CombatOps, HitstopOp, JointChannelKind, Quat } from './contract';
import type { Vec3 } from '../model/identity';
import { IDENTITY_QUAT, mulQuat, quatFromEulerXyzDeg } from './quat';
import { nextTime, previousTime } from './timing';

const EPS = 1e-6;
const HITSTOP_TICKS = 6;
const MIN_HITSTOP_TICK = -HITSTOP_TICKS;
const MAX_HITSTOP_TICK = 2 * HITSTOP_TICKS - 1;

const axisScale = (axis: 'x' | 'y' | 'z', s: number): Vec3 => {
  const inv = 1 / Math.sqrt(s);
  return axis === 'x' ? [s, inv, inv] : axis === 'z' ? [inv, inv, s] : [inv, s, inv];
};

const hitstopWindow = (op: HitstopOp): { readonly from: number; readonly to: number } | null =>
  op.hold > EPS ? { from: op.at - EPS, to: nextTime(op.at + op.hold + EPS) } : null;

const tickTime = (op: HitstopOp, tick: number): number => op.at + (tick / HITSTOP_TICKS) * op.hold;

const activeHitstop = (
  hitstops: readonly HitstopOp[] | undefined,
  time: number,
): { readonly op: HitstopOp; readonly tick: number } | null => {
  for (const op of hitstops ?? []) {
    const window = hitstopWindow(op);
    if (!window || time < window.from || time >= window.to) continue;
    for (let tick = MAX_HITSTOP_TICK; tick >= MIN_HITSTOP_TICK; tick -= 1) {
      if (time >= tickTime(op, tick)) return { op, tick };
    }
    return { op, tick: MIN_HITSTOP_TICK };
  }
  return null;
};

/** Remap clip time through hitstop freeze windows and compute deterministic micro-shake. */
export const evaluateHitstop = (
  hitstops: readonly HitstopOp[] | undefined,
  time: number,
): {
  readonly evalTime: number;
  readonly frozen: boolean;
  readonly shakeOffset: Vec3;
  readonly shakeJointId?: string;
} => {
  const active = activeHitstop(hitstops, time);
  if (!active) return { evalTime: time, frozen: false, shakeOffset: [0, 0, 0] };
  const amp = active.tick % 2 === 0 ? active.op.shake : -active.op.shake;
  return {
    evalTime: active.op.at,
    frozen: true,
    shakeOffset: [amp, -amp * 0.6, amp * 0.4],
    ...(active.op.jointId ? { shakeJointId: active.op.jointId } : {}),
  };
};

/**
 * A combat-operator discontinuity at the evaluator's exact first post-transition time.
 * Without `jointId`/`shakeTarget` it touches every channel of every joint.
 */
export interface CombatTransition {
  readonly time: number;
  readonly jointId?: string;
  readonly property?: JointChannelKind;
  readonly shakeTarget?: boolean;
}

/**
 * Every STEP-like discontinuity of the combat operators (smear on/off, hitstop shake ticks,
 * hitstop entry/release) from the same timings that the combat evaluator reads.
 */
export const collectCombatTransitions = (
  ops: CombatOps | undefined,
): readonly CombatTransition[] => {
  if (!ops) return [];
  const transitions: CombatTransition[] = [];
  for (const op of ops.smears ?? []) {
    transitions.push(
      { time: op.start - EPS, jointId: op.jointId, property: 'scale' },
      { time: nextTime(op.end + EPS), jointId: op.jointId, property: 'scale' },
    );
  }
  const hitstops = ops.hitstops ?? [];
  const times = new Set<number>();
  for (const op of hitstops) {
    const window = hitstopWindow(op);
    if (!window) continue;
    times.add(window.from);
    for (let tick = MIN_HITSTOP_TICK; tick <= MAX_HITSTOP_TICK; tick += 1) {
      const t = tickTime(op, tick);
      if (t >= window.from && t < window.to) times.add(t);
    }
    times.add(window.to);
  }
  for (const time of times) {
    const before = activeHitstop(hitstops, previousTime(time));
    const after = activeHitstop(hitstops, time);
    if (before?.op !== after?.op) {
      transitions.push({ time });
    } else if (after && before?.tick !== after.tick && after.op.shake !== 0) {
      transitions.push({
        time,
        property: 'position',
        ...(after.op.jointId ? { jointId: after.op.jointId } : { shakeTarget: true }),
      });
    }
  }
  return transitions;
};

/** Evaluate all active CombatOps (squash, smear, recoil) for a joint at time t. */
export const evaluateCombatForJoint = (
  ops: CombatOps | undefined,
  jointId: string,
  time: number,
): {
  readonly positionOffset: Vec3;
  readonly rotationDelta: Quat;
  readonly scaleMultiplier: Vec3;
} => {
  if (!ops) {
    return { positionOffset: [0, 0, 0], rotationDelta: IDENTITY_QUAT, scaleMultiplier: [1, 1, 1] };
  }
  let yOff = 0;
  let scaleMultiplier: Vec3 = [1, 1, 1];
  const mulScale = (s: Vec3) => {
    scaleMultiplier = [
      scaleMultiplier[0] * s[0],
      scaleMultiplier[1] * s[1],
      scaleMultiplier[2] * s[2],
    ];
  };
  for (const sq of ops.squashes ?? []) {
    if (sq.jointId !== jointId) continue;
    const halfDur = 0.5 * Math.max(0.04, sq.duration ?? 0.16);
    const dt = Math.abs(time - sq.at);
    if (dt >= halfDur) continue;
    const amount = sq.amount * smoothstep01(1 - dt / halfDur);
    if (Math.abs(amount) <= EPS) continue;
    const s = Math.max(0.25, 1 + amount);
    mulScale(axisScale(sq.axis, s));
    if (sq.axis === 'y') yOff += (s - 1) * (sq.pivotHeight ?? 0);
  }
  for (const sm of ops.smears ?? []) {
    if (sm.jointId !== jointId || time < sm.start - EPS || time >= nextTime(sm.end + EPS)) continue;
    mulScale(axisScale(sm.axis ?? 'y', Math.max(0.25, sm.stretch)));
  }
  let rotationDelta = IDENTITY_QUAT;
  for (const rc of ops.recoils ?? []) {
    if (rc.jointId !== jointId) continue;
    const dt = time - rc.at;
    const decay = Math.max(0.02, rc.decay);
    if (dt < 0 || dt > decay * 4) continue;
    const u = dt / decay;
    const env = Math.exp(-3.2 * u) * Math.min(1, u * 6) * Math.cos(u * Math.PI * 1.5);
    rotationDelta = mulQuat(
      rotationDelta,
      quatFromEulerXyzDeg([rc.impulseDeg[0] * env, rc.impulseDeg[1] * env, rc.impulseDeg[2] * env]),
    );
  }
  return { positionOffset: [0, yOff, 0], rotationDelta, scaleMultiplier };
};

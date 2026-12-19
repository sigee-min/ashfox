import { GAIT_PRESETS } from '../../../library/sdk/language/gait';
import {
  GAIT_DEFAULT_FOOT_ANCHORS,
  type CueEvent,
  type FootLockWindow,
  type GaitFootRole,
  type GaitJointRole,
  type GaitSpec,
  type JointTrack,
  type TransformKeyframe,
} from './contract';
import type { Vec3 } from '../model/identity';

const TAU = Math.PI * 2;

export interface FootTargetSample {
  readonly time: number;
  readonly offset: Vec3;
  readonly grounded: boolean;
}

interface GaitSynthesis {
  readonly tracks: readonly JointTrack[];
  readonly footContacts: Readonly<Record<string, readonly FootLockWindow[]>>;
  readonly footTargets: Readonly<Record<string, readonly FootTargetSample[]>>;
  readonly cues: readonly CueEvent[];
}

const evaluateFootOffset = (
  phase: number,
  duty: number,
  stride: number,
  lift: number,
): { readonly offset: Vec3; readonly grounded: boolean } => {
  const p = ((phase % 1) + 1) % 1;
  const halfStride = 0.5 * stride;
  if (duty > 0 && p < duty)
    return { offset: [0, 0, -halfStride + (p / duty) * stride], grounded: true };
  const u = (p - duty) / Math.max(0.05, 1 - duty);
  return { offset: [0, Math.sin(Math.PI * u) * lift, halfStride - u * stride], grounded: false };
};

const legAnglesDeg = (
  phase: number,
  swingDeg: number,
  liftRatio: number,
): readonly [number, number] => {
  const a = TAU * phase;
  return [Math.sin(a) * swingDeg, Math.max(0, -Math.cos(a)) * swingDeg * 0.9 * liftRatio];
};

const createContactWindows = (duty: number, offset: number): readonly FootLockWindow[] => {
  if (duty <= 0) return [];
  const start = offset % 1;
  const end = start + duty;
  return end <= 1
    ? [{ start, end }]
    : [
        { start, end: 1 },
        { start: 0, end: end - 1 },
      ];
};

const buildGaitCues = (
  spec: GaitSpec,
  p: { readonly avian: boolean; readonly hop: boolean },
  safeDur: number,
): CueEvent[] => {
  if (p.avian) return [];
  const sound = spec.footstepSound ?? 'footstep_default';
  const leftAnchor = spec.leftFootAnchor ?? GAIT_DEFAULT_FOOT_ANCHORS.left;
  return p.hop
    ? [{ kind: 'sound', time: 0, name: sound, anchor: leftAnchor }]
    : [
        { kind: 'sound', time: 0, name: sound, anchor: leftAnchor },
        {
          kind: 'sound',
          time: Number((safeDur * 0.5).toFixed(4)),
          name: sound,
          anchor: spec.rightFootAnchor ?? GAIT_DEFAULT_FOOT_ANCHORS.right,
        },
      ];
};

const footWindowMap = (
  left: string | null,
  right: string | null,
  duty: number,
  rightOffset: number,
): Readonly<Record<string, readonly FootLockWindow[]>> => {
  const out: Record<string, readonly FootLockWindow[]> = {};
  if (left !== null) out[left] = createContactWindows(duty, 0);
  if (right !== null) out[right] = createContactWindows(duty, rightOffset);
  return out;
};

export const gaitFootLimbId = (spec: GaitSpec, side: GaitFootRole) => spec.feet[side];

/** Compile procedural locomotion into multi-joint tracks, foot targets, contacts, and cues. */
export const compileGait = (spec: GaitSpec, duration: number, fps = 30): GaitSynthesis => {
  const base = GAIT_PRESETS[spec.kind];
  const p = {
    ...base,
    stride: spec.stride ?? base.stride,
    lift: spec.lift ?? base.lift,
    bounce: spec.bounce ?? base.bounce,
    hipSway: spec.hipSway ?? base.hipSway,
    counterTwist: spec.counterTwist ?? base.counterTwist,
    lean: spec.lean ?? base.lean,
    armSwing: spec.armSwing ?? base.armSwing,
  };
  const safeDur = Math.max(0.1, duration);
  const steps = Math.max(12, Math.round(safeDur * Math.max(12, fps)));
  const curve = { kind: 'linear' } as const;
  const roleDefs: readonly (readonly [GaitJointRole, JointTrack['property']])[] = [
    ['pelvis', 'position'],
    ['pelvis', 'rotation'],
    ['torso', 'rotation'],
    ['thigh_l', 'rotation'],
    ['shin_l', 'rotation'],
    ['thigh_r', 'rotation'],
    ['shin_r', 'rotation'],
    ['arm_l', 'rotation'],
    ['arm_r', 'rotation'],
  ];
  const keyBufs: TransformKeyframe[][] = roleDefs.map(() => []);
  const leftTargets: FootTargetSample[] = [];
  const rightTargets: FootTargetSample[] = [];
  const swingScale = Math.min(48, p.stride * 3.4);
  const liftScale = Math.max(0.6, p.lift / 2.5);

  for (let i = 0; i <= steps; i += 1) {
    const u = i === steps ? 0 : i / steps;
    const t = Number(((i / steps) * safeDur).toFixed(6));
    const a = TAU * u;
    const bounceY = p.avian
      ? Math.sin(a) * p.bounce
      : p.hop
        ? Math.max(-0.4 * p.bounce, Math.sin(a) * p.bounce)
        : -Math.cos(2 * a) * p.bounce;
    const pelvisRoll = Math.sin(a) * p.hipSway;
    const rightPhase = p.hop || p.avian ? u : (u + 0.5) % 1;
    const legL = legAnglesDeg(u, swingScale, liftScale);
    const legR = legAnglesDeg(rightPhase, swingScale, liftScale);
    const armPhaseL = p.quadruped ? (u + 0.35) % 1 : rightPhase;
    const armPhaseR = p.quadruped ? (u + 0.85) % 1 : u;
    const vals: readonly Vec3[] = [
      [Math.sin(a) * (p.hipSway * 0.08), bounceY, 0],
      [-p.lean * 0.25, Math.cos(a) * (p.counterTwist * 0.45), pelvisRoll],
      [-p.lean * 0.75, -Math.cos(a) * p.counterTwist, -pelvisRoll * 0.5],
      [legL[0], 0, 0],
      [legL[1], 0, 0],
      [legR[0], 0, 0],
      [legR[1], 0, 0],
      p.avian ? [0, 0, Math.sin(a) * p.armSwing] : [Math.sin(TAU * armPhaseL) * p.armSwing, 0, 0],
      p.avian ? [0, 0, -Math.sin(a) * p.armSwing] : [Math.sin(TAU * armPhaseR) * p.armSwing, 0, 0],
    ];
    for (let k = 0; k < vals.length; k += 1) keyBufs[k]!.push({ time: t, value: vals[k]!, curve });
    leftTargets.push({ time: t, ...evaluateFootOffset(u, p.stanceDuty, p.stride, p.lift) });
    rightTargets.push({
      time: t,
      ...evaluateFootOffset(rightPhase, p.stanceDuty, p.stride, p.lift),
    });
  }

  const tracks: JointTrack[] = [];
  for (let k = 0; k < roleDefs.length; k += 1) {
    const [role, property] = roleDefs[k]!;
    const jointId = spec.joints[role];
    if (jointId !== null) tracks.push({ jointId, property, keys: keyBufs[k]! });
  }
  const left = gaitFootLimbId(spec, 'foot_l');
  const right = gaitFootLimbId(spec, 'foot_r');
  const footContacts = footWindowMap(left, right, p.stanceDuty, p.hop || p.avian ? 0 : 0.5);
  const footTargets: Record<string, readonly FootTargetSample[]> = {};
  if (left !== null) footTargets[left] = leftTargets;
  if (right !== null) footTargets[right] = rightTargets;
  return { tracks, footContacts, footTargets, cues: buildGaitCues(spec, p, safeDur) };
};

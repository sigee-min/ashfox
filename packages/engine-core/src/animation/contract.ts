import type { AuditSubmetricShape } from '@ashfox/internal-contracts';
import type { GaitProfile } from './gaitProfiles';
import type { JointBinding } from '../model/joint';
import type { Vec3 } from '../model/identity';
import type { MotionCue, TransformChannelProperty } from '../model/motion';

export type Quat = readonly [number, number, number, number];

export const MOTION_JOINT_SAMPLE_BUDGET = 65_536;

export const CURVE_KINDS = [
  'linear',
  'step',
  'smooth',
  'ease_in',
  'ease_out',
  'ease_in_out',
  'cubic',
  'snap',
  'anticipate',
  'overshoot',
  'bounce',
  'elastic',
] as const;

export type CurveKind = (typeof CURVE_KINDS)[number];

export interface CurveSpec {
  readonly kind: CurveKind;
  readonly params?: readonly number[];
}

export type JointChannelKind = TransformChannelProperty;

export interface JointLimits {
  readonly pitch?: readonly [number, number];
  readonly yaw?: readonly [number, number];
  readonly roll?: readonly [number, number];
}

export interface RigJoint extends JointBinding {
  readonly id: string;
  readonly parentId: string | null;
  readonly channels: readonly JointChannelKind[];
  readonly restPosition: Vec3;
  readonly restRotation: Quat;
  readonly restScale: Vec3;
  readonly mirror?: string;
  readonly limits?: JointLimits;
}

export interface ChainSpec {
  readonly id: string;
  readonly joints: readonly string[];
}

export interface FootLockWindow {
  readonly start: number;
  readonly end: number;
}

export interface IkLimbSpec {
  readonly referenceLength?: number;
  readonly id: string;
  readonly chain: readonly [string, string];
  readonly endEffectorId: string;
  readonly pole: Vec3;
  readonly ground?: number;
  readonly mirror?: string;
  readonly footLockWindows?: readonly FootLockWindow[];
  readonly groundVelocity?: Vec3;
  readonly yawRate?: number;
}

export interface SecondarySpec {
  readonly id: string;
  readonly targetKind: 'chain' | 'joint';
  readonly targetId: string;
  readonly stiffness: number;
  readonly damping: number;
  readonly gravity?: number;
  readonly drag?: number;
  readonly lagSeconds?: number;
}

export const WAVE_KINDS = ['breath', 'flap', 'simplex'] as const;
export type WaveKind = (typeof WAVE_KINDS)[number];

export interface WaveSpec {
  readonly kind: WaveKind;
  readonly period: number;
  readonly inhale?: number;
  readonly downRatio?: number;
  readonly freq?: number;
  readonly amp?: number;
  readonly seed?: number;
  readonly comLiftAmp?: number;
}

/** Gait-synthesized joint roles; each resolves to one rig joint or is disabled (`null`). */
export const GAIT_JOINT_ROLES = [
  'pelvis',
  'torso',
  'thigh_l',
  'shin_l',
  'thigh_r',
  'shin_r',
  'arm_l',
  'arm_r',
] as const;

export type GaitJointRole = (typeof GAIT_JOINT_ROLES)[number];

/** Bilateral preset inputs; each resolves to one rig `ik_limb` or is disabled (`null`). */
export const GAIT_FOOT_ROLES = ['foot_l', 'foot_r'] as const;

export type GaitFootRole = (typeof GAIT_FOOT_ROLES)[number];

export interface GaitFoot {
  readonly pair: number;
  readonly side: 'left' | 'right';
  readonly limb: string;
  readonly anchor: string;
  readonly phase: number;
}

export interface GaitSpec {
  readonly kind: string;
  readonly profile: GaitProfile;
  /** A null binding explicitly disables the track. */
  readonly joints: Readonly<Record<GaitJointRole, string | null>>;
  readonly feet: readonly GaitFoot[];
  readonly neighbors?: readonly (readonly [string, string])[];
  readonly turn?: number;
  readonly stride?: number;
  readonly lift?: number;
  readonly bounce?: number;
  readonly hipSway?: number;
  readonly counterTwist?: number;
  readonly lean?: number;
  readonly armSwing?: number;
  readonly stanceDuty?: number;
  readonly phaseOffset?: number;
  readonly speed?: number;
  readonly direction?: Vec3;
  readonly footstepSound?: string;
}

export interface SquashOp {
  readonly kind: 'squash';
  readonly jointId: string;
  readonly at: number;
  readonly duration?: number;
  readonly axis: 'x' | 'y' | 'z';
  readonly amount: number;
  readonly pivotHeight?: number;
}

export interface SmearOp {
  readonly kind: 'smear';
  readonly jointId: string;
  readonly start: number;
  readonly end: number;
  readonly stretch: number;
  readonly axis?: 'x' | 'y' | 'z';
}

export interface HitstopOp {
  readonly kind: 'hitstop';
  readonly at: number;
  readonly hold: number;
  readonly shake: number;
  readonly jointId?: string;
}

export interface RecoilOp {
  readonly kind: 'recoil';
  readonly jointId: string;
  readonly at: number;
  readonly impulseDeg: Vec3;
  readonly decay: number;
}

export interface CombatOps {
  readonly squashes?: readonly SquashOp[];
  readonly smears?: readonly SmearOp[];
  readonly hitstops?: readonly HitstopOp[];
  readonly recoils?: readonly RecoilOp[];
}

export interface TransformKeyframe {
  readonly time: number;
  readonly value: Vec3;
  readonly curve?: CurveSpec;
}

export interface JointTrack {
  readonly jointId: string;
  readonly property: JointChannelKind;
  readonly keys: readonly TransformKeyframe[];
}

export const LAYER_MODES = ['base', 'override', 'additive'] as const;
export type LayerBlendMode = (typeof LAYER_MODES)[number];

type MirrorMode = 'antiphase' | 'sync';

export interface WaveTrackBinding {
  readonly jointId: string;
  readonly property: JointChannelKind;
  readonly axis: 'x' | 'y' | 'z';
  readonly spec: WaveSpec;
  readonly scale?: number;
}

export interface PoseKeyframe {
  readonly time: number;
  readonly poseId: string;
  readonly curve?: CurveSpec;
}

export interface LayerSpec {
  readonly id: string;
  readonly mode: LayerBlendMode;
  readonly weight?: number;
  readonly mask?: readonly string[];
  readonly mirrorMode?: MirrorMode;
  readonly tracks?: readonly JointTrack[];
  readonly gait?: GaitSpec;
  readonly waves?: readonly WaveTrackBinding[];
  readonly poseKeys?: readonly PoseKeyframe[];
}

export type CueEvent = Readonly<MotionCue>;
export type ContactCue = Omit<CueEvent, 'eventId'>;

export interface JointPose {
  readonly position?: Vec3;
  readonly rotationDeg?: Vec3;
  readonly scale?: Vec3;
}

export interface MotionPose {
  readonly id: string;
  readonly joints: Readonly<Record<string, JointPose>>;
}

export interface BakedKey {
  readonly time: number;
  readonly value: Vec3 | Quat;
  readonly interpolation: 'linear' | 'step';
}

export interface BakedChannel {
  readonly jointId: string;
  readonly property: JointChannelKind;
  readonly keys: readonly BakedKey[];
}

export interface RigSpec {
  readonly joints: readonly RigJoint[];
  readonly chains?: readonly ChainSpec[];
  readonly ikLimbs?: readonly IkLimbSpec[];
}

export interface SkinBonePoints {
  readonly boneId: string;
  readonly localPoints: readonly Vec3[];
}

export interface LoadWindow extends FootLockWindow {
  readonly joint: string;
  readonly weight: number;
  readonly slip: Vec3;
}
export type MotionSource =
  | {
      kind: 'flight';
      keys: readonly import('../../../library/sdk/language/motion').TravelKey[];
    }
  | {
      kind: 'patch';
      width: number;
      depth: number;
      heading: number;
      loads: readonly LoadWindow[];
    }
  | {
      kind: 'chain';
      joints: readonly string[];
      wavelength: number;
      amplitude: number;
      direction: number;
      anchored: boolean;
      loads: readonly LoadWindow[];
    };
export interface ClipSpec {
  readonly source?: MotionSource;
  readonly purpose?: import('../model/motion').MotionPurpose;
  readonly id: string;
  readonly name: string;
  readonly duration: number;
  readonly fps: number;
  readonly loop: 'once' | 'loop';
  readonly loopMode?: 'once' | 'loop' | 'hold_on_last_frame';
  readonly rig: RigSpec;
  readonly layers: readonly LayerSpec[];
  readonly poses?: readonly MotionPose[];
  readonly secondaries?: readonly SecondarySpec[];
  readonly combat?: CombatOps;
  readonly cues?: readonly CueEvent[];
  readonly skinBounds?: readonly SkinBonePoints[];
}

export interface BakedClip {
  readonly travel?: import('../../../library/sdk/language/motion').TravelCurve;
  readonly purpose?: import('../model/motion').MotionPurpose;
  readonly id: string;
  readonly name: string;
  readonly duration: number;
  readonly fps: number;
  readonly loop: 'once' | 'loop';
  readonly loopMode?: 'once' | 'loop' | 'hold_on_last_frame';
  readonly channels: readonly BakedChannel[];
  readonly cues: readonly CueEvent[];
  readonly sampledFrames: number;
}

export type MotionAuditMetric = AuditSubmetricShape;

export interface MotionAuditReport {
  readonly schemaVersion: 1;
  readonly passed: boolean;
  readonly score: number;
  readonly metrics: readonly MotionAuditMetric[];
  readonly deductions: readonly string[];
}

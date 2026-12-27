import type { LocalTravel } from '../../../adapters/v185';
import type { SpatialPoint } from '../../../adapters/v185';

/** Upright capsule in world metres, +Y up. Height includes both end caps. */
export interface CapsuleConfig {
  readonly height: number;
  readonly radius: number;
  readonly stepHeight: number;
  /** Minimum upward normal component, cosine of the maximum slope. */
  readonly minGroundY: number;
  /** Downward acceleration in m/s² and takeoff speed in m/s. */
  readonly gravity: number;
  readonly jumpSpeed: number;
  /** Inverse seconds at full immersion, and fraction of gravity cancelled at full immersion. */
  readonly waterDrag: number;
  readonly buoyancy: number;
}

export type CapsuleTravel =
  | { readonly kind: 'host'; readonly velocity: SpatialPoint }
  | { readonly kind: 'root'; readonly delta: LocalTravel };

export interface CapsuleIntent {
  readonly jump?: boolean;
  /** One velocity change in m/s. */
  readonly impulse?: SpatialPoint;
  /** Optional exact support-point chord in metres for a rotating platform.
   * Replaces the matching feature's linear velocity times dt. */
  readonly support?: { readonly id: string; readonly delta: SpatialPoint };
}

/** One caller-owned state per actor. Initialise at the foot point, with zero momentum.
 * Each step consumes one fixed interval in seconds. The spatial epoch must change
 * on any change in revision, residency, poses, velocities or actor placement.
 * Freeze poses for all casts (Bevy pose/refit horizon zero). */
export interface CapsuleState {
  readonly position: SpatialPoint;
  /** Unwrapped yaw around +Y. Resolve LocalTravel in this previous frame, then turn. */
  readonly yawRadians: number;
  /** Persistent velocity from forces only. Host velocity and root travel expire each step. */
  readonly velocity: SpatialPoint;
  readonly groundId?: string;
  readonly groundNormal: SpatialPoint;
  readonly immersion: number;
  readonly mode: 'grounded' | 'airborne' | 'swimming';
  /** World travel including support and recovery. Rejected = proposed minus actual, never banked. */
  readonly actual: SpatialPoint;
  readonly rejected: SpatialPoint;
  /** Last opposing feature. Incomplete queries roll back the entire step. */
  readonly contactId?: string;
  readonly status: 'ok' | 'blocked' | 'unknown' | 'truncated' | 'invalid';
}

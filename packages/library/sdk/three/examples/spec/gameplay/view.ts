import type { SpatialPoint } from '../../../adapters/v185';

/** First context wins per control. Codes use KeyboardEvent.code, Mouse0..2,
 * MouseX/Y, Wheel, PadSouth, PadLeftStickX etc. Positive stick Y points up. */
export interface PlayerBinding {
  control: string;
  action: string;
  scale?: number;
  deadZone?: number;
}
export interface PlayerEdge {
  action: string;
  pressed: boolean;
}
export type GameplayMode = 'first' | 'shoulder' | 'overhead';
/** World metres, radians, vertical FOV in degrees. Yaw zero faces -Z,
 * positive yaw turns left, positive pitch looks up. */
export interface ViewFrame {
  mode: GameplayMode;
  /** Presented root plus a stable eye offset. Keep inside the motor capsule. */
  pivot: SpatialPoint;
  /** Posed eye in presentation space. Supply the stabilised socket by default,
   * or the full animated socket for head bob. */
  eye?: SpatialPoint;
  yaw: number;
  pitch: number;
  distance: number;
  shoulder: number;
  aim: number;
  fov: number;
  aimFov: number;
  /** Current host-selected target, absent immediately on removal. */
  target?: SpatialPoint;
  /** Cursor NDC on the horizontal pivot plane. */
  cursor?: readonly [number, number];
  cut?: boolean;
}
export interface ViewLimits {
  minPitch: number;
  maxPitch: number;
  minDistance: number;
  maxDistance: number;
  /** Metres around the pivot containing the owner's head. */
  headRadius: number;
}

export const CUE_SEMANTICS = [
  'impact',
  'hitstop',
  'hit_window',
  'cancel_window',
  'i_frame',
  'projectile_release',
  'reload_insert',
] as const;
export type CueSemantic = (typeof CUE_SEMANTICS)[number];

export const TIMELINE_SEMANTICS = [
  ...CUE_SEMANTICS,
  'footstep',
  'sound_cue',
  'vfx_trigger',
  'event',
] as const;
export type TimelineSemantic = (typeof TIMELINE_SEMANTICS)[number];

export interface CueBoundary {
  readonly eventId: string;
  readonly phase: number;
  readonly edge: 'close' | 'open' | 'point';
  readonly semantic: TimelineSemantic;
  readonly kind: 'sound' | 'vfx' | 'event';
  readonly name: string;
  readonly anchor?: string;
  readonly foot?: string;
  readonly payload?: Readonly<Record<string, string | number | boolean>>;
}

export const isRestPurpose = (purpose?: MotionPurpose): boolean =>
  purpose === 'rest' || purpose === 'aim_rest';

export const MOTION_PURPOSES = [
  'action',
  'rest',
  'aim',
  'aim_rest',
  'stride',
  'symmetric_stride',
  'collapse',
] as const;
export type MotionPurpose = (typeof MOTION_PURPOSES)[number];

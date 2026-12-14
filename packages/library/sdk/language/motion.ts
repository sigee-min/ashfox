// Canonical clip label required by animated product consumers.
export const CANONICAL_IDLE_CLIP_NAME = 'idle';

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

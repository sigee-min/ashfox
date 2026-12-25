export const CUE_SEMANTICS = ['contact', 'impact', 'hitstop'] as const;
export type CueSemantic = (typeof CUE_SEMANTICS)[number];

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

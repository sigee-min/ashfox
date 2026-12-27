export const JOINT_ROLES = [
  'root',
  'hips',
  'spine',
  'chest',
  'neck',
  'head',
  'upper_limb',
  'lower_limb',
  'end_limb',
  'digit',
  'tail',
  'wing',
  'prop',
] as const;
export const SOCKET_ROLES = ['grip', 'armor', 'effect', 'support'] as const;
export type SocketRole = (typeof SOCKET_ROLES)[number];
export const isMountRole = (role: unknown) => role !== 'support' && role !== 'effect';
export const isWeaponMeta = (schema: string) => schema.split('.').at(-1) === 'WeaponMeta';
export const LIMBS = ['arm', 'leg', 'wing', 'tentacle'] as const;
export const SIDES = ['left', 'right', 'none'] as const;
export const LOCOMOTION = ['biped', 'quadruped', 'flight', 'crawl', 'hop'] as const;
export const LIMB_PAIRS = ['front', 'back'] as const;

export const jointLayer = ({ role, limb }: JointBinding): JointBinding['layer'] => {
  if (!role) return undefined;
  if (role === 'root' || role === 'hips' || role === 'tail') return 'base';
  if (role !== 'upper_limb' && role !== 'lower_limb' && role !== 'end_limb') return 'upper';
  if (limb === 'leg') return 'base';
  return limb === 'arm' || limb === 'wing' ? 'upper' : undefined;
};

export const LEAF_MOTIONS = [
  'hinge_x',
  'hinge_y',
  'hinge_z',
  'slide_x',
  'slide_y',
  'slide_z',
] as const;

export interface JointBinding {
  readonly leaf?: (typeof LEAF_MOTIONS)[number];
  readonly aimWeight?: number;
  readonly layer?: 'base' | 'upper';
  readonly role?: (typeof JOINT_ROLES)[number] | null;
  readonly limb?: (typeof LIMBS)[number];
  readonly side?: (typeof SIDES)[number];
  readonly pair?: (typeof LIMB_PAIRS)[number];
  readonly locomotion?: (typeof LOCOMOTION)[number];
  readonly attachment?: string;
}

export const jointBinding = ({
  leaf,
  role,
  layer,
  limb,
  side,
  pair,
  locomotion,
  attachment,
  aimWeight,
}: JointBinding): JointBinding => ({
  ...(leaf && { leaf }),
  ...(role && { role }),
  ...(layer && { layer }),
  ...(side && { side }),
  ...(limb && { limb }),
  ...(pair && { pair }),
  ...(locomotion && { locomotion }),
  ...(aimWeight !== undefined && { aimWeight }),
  ...(attachment && { attachment }),
});

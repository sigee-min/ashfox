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
export const SOCKET_ROLES = ['grip', 'armor'] as const;
export type SocketRole = (typeof SOCKET_ROLES)[number];
export const LIMBS = ['arm', 'leg', 'wing', 'tentacle'] as const;
export const SIDES = ['left', 'right', 'none'] as const;
export const LOCOMOTION = ['biped', 'quadruped', 'flight', 'crawl', 'hop'] as const;
export const LIMB_PAIRS = ['front', 'back'] as const;

export interface JointBinding {
  readonly role?: (typeof JOINT_ROLES)[number] | null;
  readonly limb?: (typeof LIMBS)[number];
  readonly side?: (typeof SIDES)[number];
  readonly pair?: (typeof LIMB_PAIRS)[number];
  readonly locomotion?: (typeof LOCOMOTION)[number];
  readonly attachment?: string;
}

export const jointBinding = ({
  role,
  limb,
  side,
  pair,
  locomotion,
  attachment,
}: JointBinding): JointBinding => ({
  ...(role && { role }),
  ...(side && { side }),
  ...(limb && { limb }),
  ...(pair && { pair }),
  ...(locomotion && { locomotion }),
  ...(attachment && { attachment }),
});

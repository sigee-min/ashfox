import type { LEAF_MOTIONS } from '../../../library/sdk/spec/gameNested';
import type { PoseMask } from '../../../library/sdk/language/poseBindings';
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

export interface JointBinding {
  readonly motionChannels?: readonly string[];
  readonly leaf?: (typeof LEAF_MOTIONS)[number];
  readonly aimWeight?: number;
  readonly lookWeight?: number;
  readonly masks?: readonly PoseMask[];
  readonly role?: (typeof JOINT_ROLES)[number] | null;
  readonly limb?: (typeof LIMBS)[number];
  readonly side?: (typeof SIDES)[number];
  readonly pair?: (typeof LIMB_PAIRS)[number];
  readonly locomotion?: (typeof LOCOMOTION)[number];
  readonly attachment?: string;
}

export const jointBinding = ({
  motionChannels,
  leaf,
  role,
  masks,
  limb,
  side,
  pair,
  locomotion,
  attachment,
  aimWeight,
  lookWeight,
}: JointBinding): JointBinding => ({
  ...(motionChannels && { motionChannels }),
  ...(leaf && { leaf }),
  ...(role && { role }),
  ...(masks && { masks }),
  ...(side && { side }),
  ...(limb && { limb }),
  ...(pair && { pair }),
  ...(locomotion && { locomotion }),
  ...(aimWeight !== undefined && { aimWeight }),
  ...(lookWeight !== undefined && { lookWeight }),
  ...(attachment && { attachment }),
});

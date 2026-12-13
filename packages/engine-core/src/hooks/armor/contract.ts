/**
 * Closed single source of truth (SSOT) for canonical Native Armor slot contracts across
 * humanoid (`BipedRig`) and quadruped (`QuadrupedRig`) rigs, plus exterior shell clearance rules.
 * `packages/library/std/model/rig/{biped,quadruped}.ashfox` declare the same `armor_*` sockets;
 * `tests/program/asset/armorslots.test.ts` compiles both rigs and asserts exact bidirectional
 * slot-to-joint parity against `ARMOR_RIG_SLOTS`, so neither side can drift.
 */

export const ARMOR_MIN_CLEARANCE_U = 0.25;
export const ARMOR_PIECE_META_SCHEMA_ID = 'std.ArmorPieceMeta';
export const ARMOR_PIECE_RIG_NAME = 'ArmorPieceRig';

export const BIPED_ARMOR_SLOTS = Object.freeze({
  armor_head: 'head',
  armor_chest: 'chest',
  armor_shoulder_l: 'left_arm',
  armor_shoulder_r: 'right_arm',
  armor_arm_l: 'left_forearm',
  armor_arm_r: 'right_forearm',
  armor_hand_l: 'left_hand',
  armor_hand_r: 'right_hand',
  armor_waist: 'pelvis',
  armor_back: 'chest',
  armor_leg_l: 'left_leg',
  armor_leg_r: 'right_leg',
  armor_foot_l: 'left_foot',
  armor_foot_r: 'right_foot',
} as const);

export const QUADRUPED_ARMOR_SLOTS = Object.freeze({
  armor_head: 'head',
  armor_neck: 'neck',
  armor_chest: 'chest',
  armor_torso: 'spine',
  armor_saddle: 'spine',
  armor_leg_fl: 'front_left_upper',
  armor_leg_fr: 'front_right_upper',
  armor_leg_bl: 'back_left_thigh',
  armor_leg_br: 'back_right_thigh',
} as const);

export type BipedArmorSlotId = keyof typeof BIPED_ARMOR_SLOTS;
export type QuadrupedArmorSlotId = keyof typeof QUADRUPED_ARMOR_SLOTS;
export type ArmorSlotId = BipedArmorSlotId | QuadrupedArmorSlotId;

export const ARMOR_RIG_SLOTS = Object.freeze({
  BipedRig: BIPED_ARMOR_SLOTS,
  QuadrupedRig: QUADRUPED_ARMOR_SLOTS,
} as const);

export type ArmorRigContractName = keyof typeof ARMOR_RIG_SLOTS;

export interface ArmorValidationIssue {
  readonly code: 'armor.unsupported-slot' | 'armor.rig-mismatch' | 'armor.clearance-violation';
  readonly message: string;
}

export interface ModelRigMeta {
  readonly contract: string;
  readonly slots: readonly string[];
}

export interface ModelArmorMeta {
  readonly rig: string;
  readonly slot: string;
  readonly clearanceU: number;
  readonly setId?: string;
}

/** Returns true when `rig` is a built-in canonical rig contract with a closed armor slot table. */
export const isArmorRigContract = (rig: string): rig is ArmorRigContractName =>
  Object.prototype.hasOwnProperty.call(ARMOR_RIG_SLOTS, rig);

/** Look up the canonical slot-to-joint table for a built-in rig contract, or `undefined`. */
export const getArmorSlotsForRig = (rig: string): Readonly<Record<string, string>> | undefined =>
  isArmorRigContract(rig) ? ARMOR_RIG_SLOTS[rig] : undefined;

/** Returns true when `slot` is declared in the canonical slot table of `rig`. */
export const isArmorSlotForRig = (rig: string, slot: string): boolean => {
  const table = getArmorSlotsForRig(rig);
  return table !== undefined && Object.prototype.hasOwnProperty.call(table, slot);
};

/** Returns true when a socket identifier belongs to the `armor_*` namespace. */
export const isArmorSlotName = (socketId: string): boolean => socketId.startsWith('armor_');

/** Returns true when a hook schema identifier refers to `std.ArmorPieceMeta`. */
export const isArmorPieceMetaSchema = (schema: string): boolean =>
  schema === ARMOR_PIECE_META_SCHEMA_ID ||
  schema === 'ArmorPieceMeta' ||
  schema.endsWith('.ArmorPieceMeta');

/** Validates exterior shell clearance against `ARMOR_MIN_CLEARANCE_U`. */
export const validateArmorClearance = (clearanceU: number): ArmorValidationIssue | null => {
  if (!Number.isFinite(clearanceU) || clearanceU < ARMOR_MIN_CLEARANCE_U) {
    return Object.freeze({
      code: 'armor.clearance-violation',
      message: `ArmorPieceMeta clearance_u (${clearanceU}) must be >= ${ARMOR_MIN_CLEARANCE_U}u to prevent coplanar Z-fighting.`,
    });
  }
  return null;
};

/** Validates a `(rig, slot)` pair against the closed canonical rig-to-slot authority table. */
export const validateArmorSlotForCanonicalRig = (
  rig: string,
  slot: string,
): ArmorValidationIssue | null => {
  if (!isArmorRigContract(rig)) return null;
  if (isArmorSlotForRig(rig, slot)) return null;
  return Object.freeze({
    code: 'armor.unsupported-slot',
    message: `Armor slot "${slot}" is not declared on canonical rig contract "${rig}".`,
  });
};

export const ARMOR_MIN_CLEARANCE_U = 0.25;
export const ARMOR_PIECE_META_SCHEMA_ID = 'std.ArmorPieceMeta';
export const ARMOR_PIECE_RIG_NAME = 'ArmorPieceRig';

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

export const DEFAULT_LOD_DISTANCES: readonly [number, number, number] = Object.freeze([0, 18, 45]);

export const ANIM_CULL_DISTANCE = 80;

/** Canonical equipment alignment anchor order: `anchor_mount` first, falling back to `anchor_grip`. */
export const EQUIP_ALIGNMENT_ANCHORS: readonly [string, string] = Object.freeze(['mount', 'grip']);

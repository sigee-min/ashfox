import type { FacadeCraftSlots } from './trimSlotPresets';
const patchSlots = (
  base: FacadeCraftSlots,
  patch: {
    readonly plinth?: Partial<FacadeCraftSlots['plinth']>;
    readonly frame?: Partial<FacadeCraftSlots['frame']>;
    readonly opening?: Partial<FacadeCraftSlots['opening']>;
    readonly canopy?: Partial<FacadeCraftSlots['canopy']>;
    readonly crown?: Partial<FacadeCraftSlots['crown']>;
    readonly details?: Partial<FacadeCraftSlots['details']>;
  },
): FacadeCraftSlots =>
  Object.freeze({
    plinth: patch.plinth ? Object.freeze({ ...base.plinth, ...patch.plinth }) : base.plinth,
    frame: patch.frame ? Object.freeze({ ...base.frame, ...patch.frame }) : base.frame,
    opening: patch.opening ? Object.freeze({ ...base.opening, ...patch.opening }) : base.opening,
    canopy: patch.canopy ? Object.freeze({ ...base.canopy, ...patch.canopy }) : base.canopy,
    crown: patch.crown ? Object.freeze({ ...base.crown, ...patch.crown }) : base.crown,
    details: patch.details ? Object.freeze({ ...base.details, ...patch.details }) : base.details,
  });

const withExplicitTile = (slots: FacadeCraftSlots, tile: string | undefined): FacadeCraftSlots =>
  tile
    ? patchSlots(slots, {
        frame: { primaryTile: tile, beltTile: tile },
        opening: { jambTile: tile, headerTile: tile, mullionTile: tile },
        crown: { eaveTile: tile },
      })
    : slots;

/** Apply explicit trim tile or emissive accent tile overrides onto a FacadeCraftSlots bundle. */
export const applySlotOverrides = (
  slots: FacadeCraftSlots,
  explicitTile: string | undefined,
  ledTile: string | null,
): FacadeCraftSlots => {
  const next = withExplicitTile(slots, explicitTile);
  if (!ledTile) return next;
  return patchSlots(next, {
    opening: { paneTile: ledTile, paneLayer: 'emissive' },
    plinth: { revealTile: ledTile },
    frame: { accentTile: ledTile },
    canopy: { accentTile: ledTile },
    crown: { finialTile: ledTile, copingAccentTile: ledTile },
    details: { sconceGlowTile: ledTile },
  });
};

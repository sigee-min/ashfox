import {
  INDUSTRIAL_SLOTS,
  MEDIEVAL_SLOTS,
  MODERN_SLOTS,
  SCIFI_SLOTS,
  type FacadeCraftSlots,
  type TrimArchKind,
} from './trimSlotPresets';

const patchSlots = (
  base: FacadeCraftSlots,
  patch: {
    readonly plinth?: Partial<FacadeCraftSlots['plinth']>;
    readonly frame?: Partial<FacadeCraftSlots['frame']>;
    readonly opening?: Partial<FacadeCraftSlots['opening']>;
    readonly canopy?: Partial<FacadeCraftSlots['canopy']>;
    readonly crown?: Partial<FacadeCraftSlots['crown']>;
    readonly accent?: Partial<FacadeCraftSlots['accent']>;
  },
): FacadeCraftSlots =>
  Object.freeze({
    plinth: patch.plinth ? Object.freeze({ ...base.plinth, ...patch.plinth }) : base.plinth,
    frame: patch.frame ? Object.freeze({ ...base.frame, ...patch.frame }) : base.frame,
    opening: patch.opening ? Object.freeze({ ...base.opening, ...patch.opening }) : base.opening,
    canopy: patch.canopy ? Object.freeze({ ...base.canopy, ...patch.canopy }) : base.canopy,
    crown: patch.crown ? Object.freeze({ ...base.crown, ...patch.crown }) : base.crown,
    accent: patch.accent ? Object.freeze({ ...base.accent, ...patch.accent }) : base.accent,
  });

const STONE_GOTHIC_PATCH = {
  plinth: { tile: 'deepslate_bricks', capTile: 'chiseled_stone_bricks', depth: 2.2, height: 9 },
  frame: {
    primaryTile: 'weathered_stone',
    shoeTile: 'deepslate_bricks',
    capitalTile: 'chiseled_stone_bricks',
    beltTile: 'weathered_stone',
  },
  opening: {
    paneTile: 'soul_lantern',
    headerStyle: 'keystone_arch' as const,
    jambTile: 'weathered_stone',
    headerTile: 'weathered_stone',
    keystoneTile: 'chiseled_stone_bricks',
    sillTile: 'deepslate_tiles',
    mullionTile: 'riveted_iron',
  },
  canopy: {
    style: 'arch_hood' as const,
    roofTile: 'deepslate_tiles',
    trimTile: 'weathered_stone',
    bracketTile: 'riveted_iron',
    projection: 11,
  },
  crown: {
    eaveStyle: 'dentil_course' as const,
    eaveTile: 'deepslate_tiles',
    ridgeBeamTile: 'deepslate_tiles',
    finialTile: 'chiseled_stone_bricks',
    parapetStyle: 'stepped_coping' as const,
    copingTile: 'weathered_stone',
    copingAccentTile: 'chiseled_stone_bricks',
  },
  accent: {
    sconceGlowTile: 'soul_lantern',
    ventFrameTile: 'weathered_stone',
  },
};

export const SLOTS_BY_ARCH: Readonly<Record<TrimArchKind, FacadeCraftSlots>> = {
  medieval: MEDIEVAL_SLOTS,
  fantasy: patchSlots(MEDIEVAL_SLOTS, {
    plinth: { tile: 'mossy_stone_bricks', capTile: 'chiseled_stone_bricks' },
    crown: { finialTile: 'gold_block' },
    opening: { paneTile: 'soul_lantern' },
    accent: { sconceGlowTile: 'soul_lantern' },
  }),
  rustic: patchSlots(MEDIEVAL_SLOTS, {
    plinth: { tile: 'cobblestone', capTile: 'stone_bricks' },
    canopy: { roofTile: 'spruce_planks' },
    crown: { ridgeBeamTile: 'timber_trim', finialTile: 'timber_trim' },
  }),
  japanese: patchSlots(MEDIEVAL_SLOTS, {
    plinth: {
      tile: 'polished_andesite',
      capTile: 'deepslate_tiles',
      depth: 1.8,
      height: 7,
      capHeight: 2,
    },
    frame: { shoeTile: 'polished_andesite', capitalTile: 'spruce_planks' },
    opening: { sillTile: 'spruce_planks', windowAccent: 'shutter_bracket' },
    canopy: {
      roofTile: 'deepslate_tiles',
      trimTile: 'spruce_planks',
      bracketTile: 'timber_trim',
      projection: 12,
    },
    crown: {
      eaveTile: 'spruce_planks',
      ridgeBeamTile: 'deepslate_tiles',
      finialTile: 'spruce_planks',
    },
    accent: {
      pipeTile: 'copper_block',
      sconceFrameTile: 'spruce_planks',
      sconceGlowTile: 'window_glow',
      ventFrameTile: 'spruce_planks',
      ventGrilleTile: 'timber_trim',
    },
  }),
  nordic: patchSlots(MEDIEVAL_SLOTS, {
    plinth: { tile: 'cobblestone', capTile: 'stone_bricks', depth: 2.2, height: 9 },
    frame: { primaryTile: 'spruce_planks', shoeTile: 'cobblestone', capitalTile: 'timber_trim' },
    opening: {
      jambTile: 'spruce_planks',
      headerTile: 'spruce_planks',
      windowAccent: 'shutter_bracket',
    },
    canopy: { roofTile: 'spruce_planks', trimTile: 'timber_trim', bracketTile: 'timber_trim' },
    crown: { eaveTile: 'spruce_planks', ridgeBeamTile: 'spruce_planks', finialTile: 'timber_trim' },
  }),
  desert: patchSlots(MEDIEVAL_SLOTS, {
    plinth: { tile: 'terracotta', capTile: 'smooth_stone' },
    frame: {
      alwaysCornerPilasters: true,
      pilasterDepth: 1.6,
      primaryTile: 'terracotta',
      shoeTile: 'smooth_stone',
      capitalTile: 'chiseled_stone_bricks',
      beltTile: 'terracotta',
    },
    opening: {
      headerStyle: 'keystone_arch',
      jambTile: 'terracotta',
      headerTile: 'smooth_stone',
      sillTile: 'smooth_stone',
      archTile: 'terracotta',
      windowAccent: 'shutter_bracket',
    },
    canopy: {
      style: 'arch_hood',
      roofTile: 'terracotta',
      trimTile: 'smooth_stone',
      bracketTile: 'timber_trim',
      projection: 10,
    },
    crown: {
      eaveStyle: 'dentil_course',
      eaveTile: 'terracotta',
      ridgeBeamTile: 'terracotta',
      finialTile: 'smooth_stone',
      parapetStyle: 'stepped_coping',
      copingTile: 'smooth_stone',
      copingAccentTile: 'terracotta',
    },
    accent: {
      pipeTile: 'terracotta',
      sconceFrameTile: 'gold_block',
      ventFrameTile: 'terracotta',
      ventGrilleTile: 'timber_trim',
    },
  }),
  scifi: SCIFI_SLOTS,
  modern: MODERN_SLOTS,
  dungeon: patchSlots(INDUSTRIAL_SLOTS, STONE_GOTHIC_PATCH),
  gothic: patchSlots(INDUSTRIAL_SLOTS, STONE_GOTHIC_PATCH),
  industrial: INDUSTRIAL_SLOTS,
  postapoc: patchSlots(INDUSTRIAL_SLOTS, {
    plinth: { tile: 'rusted_iron', capTile: 'weathered_stone' },
    frame: { primaryTile: 'rusted_iron', beltTile: 'rusted_iron' },
    opening: { jambTile: 'rusted_iron', headerTile: 'rusted_iron', mullionTile: 'rusted_iron' },
    canopy: { trimTile: 'rusted_iron', bracketTile: 'rusted_iron' },
    crown: { eaveTile: 'rusted_iron', bracketTile: 'rusted_iron', copingTile: 'rusted_iron' },
    accent: { sconceFrameTile: 'rusted_iron', ventFrameTile: 'rusted_iron' },
  }),
};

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
    accent: { sconceGlowTile: ledTile },
  });
};

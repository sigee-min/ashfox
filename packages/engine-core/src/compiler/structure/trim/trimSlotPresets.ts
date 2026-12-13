import type { BlockRenderLayer } from '../tiles/blocks';

export type TrimArchKind =
  | 'medieval'
  | 'fantasy'
  | 'rustic'
  | 'japanese'
  | 'nordic'
  | 'desert'
  | 'scifi'
  | 'modern'
  | 'dungeon'
  | 'gothic'
  | 'industrial'
  | 'postapoc';

type PlinthStyle = 'stepped_masonry' | 'shadow_reveal' | 'armored_skirt';
type FrameAccentStyle = 'tie_beam_cap' | 'conduit_seam' | 'gusset_collar' | 'anodized_reveal';
type HeaderStyle = 'keystone_arch' | 'cornice_hood' | 'beveled_frame' | 'timber_lintel';
type WindowAccentStyle =
  'flower_box' | 'brise_soleil' | 'diagnostic_trim' | 'shutter_bracket' | 'none';
type CanopyStyle = 'bracketed_eave' | 'flat_cantilever' | 'armored_visor' | 'arch_hood' | 'none';
type EaveCrownStyle = 'rafter_tails' | 'dentil_course' | 'sleek_fascia' | 'armored_eave';
type ParapetCrownStyle = 'none' | 'stepped_coping' | 'sleek_coping' | 'armored_coping';

interface PlinthSlotSpec {
  readonly style: PlinthStyle;
  readonly tile: string;
  readonly capTile: string;
  readonly revealTile?: string;
  readonly depth: number;
  readonly height: number;
  readonly capHeight: number;
}

interface FrameSlotSpec {
  readonly alwaysCornerPilasters: boolean;
  readonly pilasterDepth: number;
  readonly primaryTile: string;
  readonly accentStyle: FrameAccentStyle;
  readonly shoeTile: string;
  readonly capitalTile: string;
  readonly accentTile: string | null;
  readonly accentLayer: BlockRenderLayer;
  readonly beltDepth: number;
  readonly beltHeight: number;
  readonly beltTile: string;
}

interface OpeningSlotSpec {
  readonly paneTile: string;
  readonly paneLayer: BlockRenderLayer;
  readonly headerStyle: HeaderStyle;
  readonly headerAccent: boolean;
  readonly jambDepth: number;
  readonly headerDepth: number;
  readonly sillDepth: number;
  readonly recessDepth: number;
  readonly jambTile: string;
  readonly headerTile: string;
  readonly keystoneTile: string;
  readonly sillTile: string;
  readonly mullionTile: string;
  readonly archTile: string;
  readonly windowAccent: WindowAccentStyle;
}

interface CanopySlotSpec {
  readonly style: CanopyStyle;
  readonly roofTile: string;
  readonly trimTile: string;
  readonly bracketTile: string;
  readonly projection: number;
  readonly accentTile: string | null;
  readonly accentLayer: BlockRenderLayer;
}

interface EaveBoard {
  readonly depth: number;
  readonly bottom: number;
  readonly top: number;
}

export const EAVE_BOARDS: Readonly<Record<EaveCrownStyle, EaveBoard>> = {
  sleek_fascia: { depth: 2.2, bottom: 3, top: 5.8 },
  dentil_course: { depth: 2, bottom: 3.5, top: 6 },
  armored_eave: { depth: 2, bottom: 2.8, top: 5.5 },
  rafter_tails: { depth: 1.8, bottom: 3.5, top: 5.5 },
};

interface CrownSlotSpec {
  readonly eaveStyle: EaveCrownStyle;
  readonly ridgeBeamTile: string;
  readonly finialTile: string;
  readonly eaveTile: string;
  readonly bracketTile: string;
  readonly parapetStyle: ParapetCrownStyle;
  readonly copingTile: string;
  readonly copingAccentTile: string;
}

interface AccentSlotSpec {
  readonly pipeTile: string;
  readonly pipeBracketTile: string;
  readonly sconceFrameTile: string;
  readonly sconceGlowTile: string;
  readonly ventFrameTile: string;
  readonly ventGrilleTile: string;
}

/** Six universal, genre-agnostic architectural craft roles for facade detailing. */
export interface FacadeCraftSlots {
  readonly plinth: PlinthSlotSpec;
  readonly frame: FrameSlotSpec;
  readonly opening: OpeningSlotSpec;
  readonly canopy: CanopySlotSpec;
  readonly crown: CrownSlotSpec;
  readonly accent: AccentSlotSpec;
}

export const MEDIEVAL_SLOTS: FacadeCraftSlots = Object.freeze({
  plinth: Object.freeze({
    style: 'stepped_masonry',
    tile: 'stone_bricks',
    capTile: 'polished_andesite',
    depth: 2.0,
    height: 8,
    capHeight: 2.5,
  }),
  frame: Object.freeze({
    alwaysCornerPilasters: false,
    pilasterDepth: 1.8,
    primaryTile: 'timber_trim',
    accentStyle: 'tie_beam_cap',
    shoeTile: 'stone_bricks',
    capitalTile: 'timber_trim',
    accentTile: 'iron_flue',
    accentLayer: 'opaque',
    beltDepth: 2.5,
    beltHeight: 3.5,
    beltTile: 'timber_trim',
  }),
  opening: Object.freeze({
    paneTile: 'window_glow',
    paneLayer: 'emissive',
    headerStyle: 'timber_lintel',
    jambDepth: 2.0,
    headerAccent: false,
    headerDepth: 2.6,
    sillDepth: 2.8,
    recessDepth: 5.5,
    jambTile: 'timber_trim',
    headerTile: 'timber_trim',
    keystoneTile: 'chiseled_stone_bricks',
    sillTile: 'stone_bricks',
    mullionTile: 'timber_trim',
    archTile: 'stone_bricks',
    windowAccent: 'flower_box',
  }),
  canopy: Object.freeze({
    style: 'bracketed_eave',
    roofTile: 'dark_oak_planks',
    trimTile: 'timber_trim',
    bracketTile: 'iron_flue',
    projection: 11,
    accentTile: null,
    accentLayer: 'opaque',
  }),
  crown: Object.freeze({
    eaveStyle: 'rafter_tails',
    ridgeBeamTile: 'dark_oak_planks',
    finialTile: 'chiseled_stone_bricks',
    eaveTile: 'dark_oak_planks',
    bracketTile: 'timber_trim',
    parapetStyle: 'none',
    copingTile: 'stone_bricks',
    copingAccentTile: 'chiseled_stone_bricks',
  }),
  accent: Object.freeze({
    pipeTile: 'iron_flue',
    pipeBracketTile: 'iron_flue',
    sconceFrameTile: 'iron_flue',
    sconceGlowTile: 'lantern',
    ventFrameTile: 'stone_bricks',
    ventGrilleTile: 'iron_flue',
  }),
});

export const SCIFI_SLOTS: FacadeCraftSlots = Object.freeze({
  plinth: Object.freeze({
    style: 'armored_skirt',
    tile: 'scifi_rib',
    capTile: 'anodized_metal',
    revealTile: 'scifi_led_cyan',
    depth: 2.0,
    height: 8,
    capHeight: 2.5,
  }),
  frame: Object.freeze({
    alwaysCornerPilasters: true,
    pilasterDepth: 2.0,
    primaryTile: 'scifi_rib',
    accentStyle: 'conduit_seam',
    shoeTile: 'anodized_metal',
    capitalTile: 'scifi_rib',
    accentTile: 'scifi_led_cyan',
    accentLayer: 'emissive',
    beltDepth: 2.5,
    beltHeight: 3.5,
    beltTile: 'scifi_rib',
  }),
  opening: Object.freeze({
    paneTile: 'scifi_led_cyan',
    paneLayer: 'emissive',
    headerStyle: 'beveled_frame',
    jambDepth: 2.0,
    headerAccent: true,
    headerDepth: 2.8,
    sillDepth: 2.6,
    recessDepth: 5.5,
    jambTile: 'scifi_rib',
    headerTile: 'scifi_rib',
    keystoneTile: 'anodized_metal',
    sillTile: 'scifi_rib',
    mullionTile: 'scifi_rib',
    archTile: 'scifi_rib',
    windowAccent: 'diagnostic_trim',
  }),
  canopy: Object.freeze({
    style: 'armored_visor',
    roofTile: 'scifi_rib',
    trimTile: 'anodized_metal',
    bracketTile: 'scifi_rib',
    projection: 12,
    accentTile: 'scifi_led_cyan',
    accentLayer: 'emissive',
  }),
  crown: Object.freeze({
    eaveStyle: 'armored_eave',
    ridgeBeamTile: 'scifi_rib',
    finialTile: 'scifi_led_cyan',
    eaveTile: 'scifi_rib',
    bracketTile: 'anodized_metal',
    parapetStyle: 'armored_coping',
    copingTile: 'scifi_rib',
    copingAccentTile: 'scifi_led_cyan',
  }),
  accent: Object.freeze({
    pipeTile: 'brushed_metal',
    pipeBracketTile: 'anodized_metal',
    sconceFrameTile: 'scifi_rib',
    sconceGlowTile: 'scifi_led_cyan',
    ventFrameTile: 'scifi_rib',
    ventGrilleTile: 'anodized_metal',
  }),
});

export const MODERN_SLOTS: FacadeCraftSlots = Object.freeze({
  plinth: Object.freeze({
    style: 'shadow_reveal',
    tile: 'concrete_coping',
    capTile: 'concrete_coping',
    revealTile: 'anodized_mullion',
    depth: 1.6,
    height: 7,
    capHeight: 2.0,
  }),
  frame: Object.freeze({
    alwaysCornerPilasters: true,
    pilasterDepth: 1.5,
    primaryTile: 'anodized_mullion',
    accentStyle: 'anodized_reveal',
    shoeTile: 'concrete_coping',
    capitalTile: 'concrete_coping',
    accentTile: 'anodized_mullion',
    accentLayer: 'opaque',
    beltDepth: 2.0,
    beltHeight: 2.5,
    beltTile: 'concrete_coping',
  }),
  opening: Object.freeze({
    paneTile: 'window_glow',
    paneLayer: 'opaque',
    headerStyle: 'cornice_hood',
    jambDepth: 1.6,
    headerAccent: false,
    headerDepth: 2.8,
    sillDepth: 2.6,
    recessDepth: 5.5,
    jambTile: 'anodized_mullion',
    headerTile: 'concrete_coping',
    keystoneTile: 'anodized_mullion',
    sillTile: 'concrete_coping',
    mullionTile: 'anodized_mullion',
    archTile: 'concrete_coping',
    windowAccent: 'brise_soleil',
  }),
  canopy: Object.freeze({
    style: 'flat_cantilever',
    roofTile: 'concrete_coping',
    trimTile: 'anodized_mullion',
    bracketTile: 'anodized_mullion',
    projection: 13,
    accentTile: null,
    accentLayer: 'opaque',
  }),
  crown: Object.freeze({
    eaveStyle: 'sleek_fascia',
    ridgeBeamTile: 'anodized_mullion',
    finialTile: 'smooth_stone',
    eaveTile: 'concrete_coping',
    bracketTile: 'anodized_mullion',
    parapetStyle: 'sleek_coping',
    copingTile: 'smooth_stone',
    copingAccentTile: 'anodized_mullion',
  }),
  accent: Object.freeze({
    pipeTile: 'anodized_mullion',
    pipeBracketTile: 'anodized_metal',
    sconceFrameTile: 'anodized_mullion',
    sconceGlowTile: 'window_glow',
    ventFrameTile: 'concrete_coping',
    ventGrilleTile: 'anodized_mullion',
  }),
});

export const INDUSTRIAL_SLOTS: FacadeCraftSlots = Object.freeze({
  plinth: Object.freeze({
    style: 'armored_skirt',
    tile: 'riveted_iron',
    capTile: 'weathered_stone',
    revealTile: 'corrugated_steel',
    depth: 2.0,
    height: 8,
    capHeight: 2.5,
  }),
  frame: Object.freeze({
    alwaysCornerPilasters: true,
    pilasterDepth: 2.0,
    primaryTile: 'riveted_iron',
    accentStyle: 'gusset_collar',
    shoeTile: 'weathered_stone',
    capitalTile: 'corrugated_steel',
    accentTile: 'weathered_stone',
    accentLayer: 'opaque',
    beltDepth: 2.5,
    beltHeight: 3.5,
    beltTile: 'riveted_iron',
  }),
  opening: Object.freeze({
    paneTile: 'window_glow',
    paneLayer: 'emissive',
    headerStyle: 'beveled_frame',
    jambDepth: 2.0,
    headerAccent: false,
    headerDepth: 2.6,
    sillDepth: 2.6,
    recessDepth: 5.5,
    jambTile: 'riveted_iron',
    headerTile: 'riveted_iron',
    keystoneTile: 'corrugated_steel',
    sillTile: 'weathered_stone',
    mullionTile: 'riveted_iron',
    archTile: 'weathered_stone',
    windowAccent: 'shutter_bracket',
  }),
  canopy: Object.freeze({
    style: 'armored_visor',
    roofTile: 'corrugated_steel',
    trimTile: 'riveted_iron',
    bracketTile: 'riveted_iron',
    projection: 12,
    accentTile: null,
    accentLayer: 'opaque',
  }),
  crown: Object.freeze({
    eaveStyle: 'armored_eave',
    ridgeBeamTile: 'corrugated_steel',
    finialTile: 'iron_flue',
    eaveTile: 'riveted_iron',
    bracketTile: 'riveted_iron',
    parapetStyle: 'armored_coping',
    copingTile: 'riveted_iron',
    copingAccentTile: 'corrugated_steel',
  }),
  accent: Object.freeze({
    pipeTile: 'iron_flue',
    pipeBracketTile: 'riveted_iron',
    sconceFrameTile: 'riveted_iron',
    sconceGlowTile: 'lantern',
    ventFrameTile: 'riveted_iron',
    ventGrilleTile: 'iron_bars',
  }),
});

type BlockRenderLayer =
  import('../../../project/stdlib/records').RecordEntry<'trim_frame'>['value']['accent_layer'];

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
  readonly revealTile?: string | undefined;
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
  readonly section: readonly (readonly [number, number])[];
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
  readonly accentTile?: string | null;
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
  readonly details: AccentSlotSpec;
}

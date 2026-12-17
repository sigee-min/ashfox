import { parseHexBytes } from '../../../textures/colorSpace';
import { surfaceIndex } from '../../surface/surfaceLookup';

const positiveWallCoordinate = (depth: number): number => 16 + depth;

export const headerSection = (o: FacadeCraftSlots['opening']) => {
  const [a, b] = o.section;
  if (!a || !b || o.section.length !== 2 || a[1] <= 0 || a[1] >= b[1])
    throw new RangeError('Expected two rising header section points');
  const depth = o.headerDepth + a[0],
    cap = o.headerDepth + b[0];
  if (!(depth > 0 && depth <= 8 && cap <= 9)) throw new RangeError('Invalid headerDepth section');
  return {
    depth,
    split: a[1],
    top: b[1],
    cap: o.headerStyle === 'beveled_frame' ? Math.max(1.2, cap) : cap,
    lower: o.headerStyle === 'cornice_hood' ? o.jambTile : o.headerTile,
    upper:
      o.headerStyle === 'cornice_hood' || o.headerStyle === 'keystone_arch'
        ? o.headerTile
        : o.keystoneTile,
  };
};

export const bracketArmInterval = (canopy: FacadeCraftSlots['canopy'], cap: number) =>
  canopy.style === 'flat_cantilever'
    ? { start: 0, end: Math.min(9, canopy.projection - 2) }
    : { start: cap, end: Math.min(9.5, canopy.projection - 2) };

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
const applySlotOverrides = (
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

export interface TrimProfile {
  readonly arch: string;
  readonly family: string;
  readonly timberFrame: boolean;
  readonly warmTile?: string | undefined;
  readonly primaryTile: string;
  readonly bracketTile: string;
  readonly corbelTile: string;
  readonly archTile: string;
  readonly beltTile: string;
  readonly accentTile: string | null;
  readonly accentLayer: BlockRenderLayer;
  readonly mullionTile: string;
  readonly showFlowerBox: boolean;
  readonly slots: FacadeCraftSlots;
}

const isAmberHex = (hex: string | undefined): boolean => {
  const bytes = parseHexBytes(hex);
  return bytes !== null && bytes[0] > bytes[2] + 40;
};

interface TrimOverrides {
  readonly trimProfiles?: TrimProfileRegistry;
  readonly trimTile?: string;
  readonly accentHex?: string;
}

const snapshotSlots = <T extends FacadeCraftSlots>(slots: T): T => {
  const copy: T = {
    ...slots,
    opening: {
      ...slots.opening,
      section: Object.freeze(
        slots.opening.section.map((p) => Object.freeze([p[0], p[1]] as const)),
      ),
    },
  };
  for (const key in copy) {
    if (!Object.hasOwn(copy, key)) continue;
    copy[key] = { ...copy[key] };
    Object.freeze(copy[key]);
  }
  return Object.freeze(copy);
};

const snapshotProfile = (profile: TrimProfile): TrimProfile =>
  Object.freeze({ ...profile, slots: snapshotSlots(profile.slots) });

// Half a block leaves room for the cap and the projecting canopy bracket.
const MAX_HEADER_DEPTH = 8;

export const resolveHeaderAccent = (profile: TrimProfile) => {
  const { opening } = profile.slots;
  if (!opening.headerAccent || opening.headerStyle !== 'beveled_frame' || !profile.accentTile)
    return null;
  return { depth: opening.headerDepth - 0.2, tile: profile.accentTile, layer: profile.accentLayer };
};

// South and east translate both endpoints, which can round distinct depths to the same coordinate.
const hasDepth = (start: number, end: number): boolean =>
  positiveWallCoordinate(start) < positiveWallCoordinate(end);

const validateHeader = (profile: TrimProfile): void => {
  const { opening, canopy } = profile.slots;
  const depth = opening.headerDepth;
  const path = `Trim profile ${profile.arch}.slots.opening.headerDepth`;
  if (!Number.isFinite(depth) || !hasDepth(0, depth) || depth > MAX_HEADER_DEPTH)
    throw new RangeError(
      `${path} must be finite, representable on every wall and in (0, ${MAX_HEADER_DEPTH}]`,
    );
  const { cap } = headerSection(opening);
  const accent = resolveHeaderAccent(profile);
  if (accent && !hasDepth(cap, accent.depth))
    throw new RangeError(`${path} leaves no space for the header accent`);
  if (canopy.style === 'none') return;
  const arm = bracketArmInterval(canopy, cap);
  if (!hasDepth(arm.start, arm.end))
    throw new RangeError(`${path} leaves no space for the canopy bracket`);
};

/** A caller-owned registry. Additional profiles register under their own arch IDs. */
export class TrimProfileRegistry {
  readonly #profiles = new Map<string, TrimProfile>();

  readonly #tileSources = new Map<string, string>();

  /** Bind custom material names to procedural surfaces for this registry only. */
  constructor(
    catalog: import('../../surface/surfaceLookup').SurfaceCatalog & {
      readonly trim?: TrimLibrary;
    },
    profiles: readonly TrimProfile[],
    tileSources: Readonly<Record<string, string>> = {},
  ) {
    for (const [name, source] of Object.entries(tileSources)) {
      if (!name.trim() || surfaceIndex(catalog).has(name) || !surfaceIndex(catalog).has(source))
        throw new Error(`Invalid trim tile: ${name} -> ${source}`);
      this.#tileSources.set(name, source);
    }
    for (const input of [...Object.values(catalog.trim?.profiles ?? {}), ...profiles]) {
      const profile = snapshotProfile(input);
      const id = profile.arch;
      if (!id.trim() || this.#profiles.has(id))
        throw new Error(`Invalid or duplicate trim profile: ${id}`);
      const tile = profile.slots.crown.eaveTile;
      if (!surfaceIndex(catalog).has(this.tileSource(tile)))
        throw new Error(`Unknown crown tile: ${tile}`);
      const { paneTile, paneLayer } = profile.slots.opening;
      if (!surfaceIndex(catalog).has(this.tileSource(paneTile)))
        throw new Error(`Unknown pane tile: ${paneTile}`);
      if (!['opaque', 'cutout', 'emissive'].includes(paneLayer))
        throw new Error(`Invalid pane layer: ${paneLayer}`);
      validateHeader(profile);
      this.#profiles.set(id, profile);
    }
  }

  tileSource(tile: string): string {
    return this.#tileSources.get(tile) ?? tile;
  }

  get(id: string): TrimProfile {
    const profile = this.#profiles.get(id);
    if (!profile) throw new Error(`Unknown trim profile: ${id}`);
    return profile;
  }
}

/** Select a structure-wide default by arch. Room-specific DNA still takes precedence locally. */
export interface StructureTrimOptions {
  readonly arch?: string;
  readonly trimProfiles?: TrimProfileRegistry;
  readonly trimTile?: string;
}

export const resolveTrimProfile = (
  library: TrimLibrary,
  id: string,
  options?: TrimOverrides,
): TrimProfile => {
  const base =
    options?.trimProfiles?.get(id) ??
    (Object.hasOwn(library.profiles, id) ? library.profiles[id] : undefined);
  if (!base) throw new Error('Unknown trim profile: ' + id);
  const explicit = options?.trimTile;
  const ledOverride = base.warmTile && isAmberHex(options?.accentHex) ? base.warmTile : null;
  if (!explicit && !ledOverride) return base;
  return Object.freeze({
    ...base,
    ...(explicit
      ? {
          primaryTile: explicit,
          corbelTile: explicit,
          beltTile: explicit,
          mullionTile: explicit,
        }
      : {}),
    accentTile: ledOverride ?? base.accentTile,
    slots: applySlotOverrides(base.slots, explicit, ledOverride),
  });
};

export interface TrimLibrary {
  readonly profiles: Readonly<Record<string, TrimProfile>>;
  readonly roomProfiles: Readonly<Record<string, string>>;
  readonly defaultArch: string | undefined;
}

export function readTrimProfiles(
  records: import('../../../project/stdlib/records').RecordRegistry,
  defaultArch: string | undefined,
  roomProfiles: Readonly<Record<string, string>>,
): TrimLibrary {
  const profiles = new Map<string, TrimProfile>();
  for (const { value } of records.all('trim_profile')) {
    if (profiles.has(value.arch)) throw new Error('Duplicate trim profile: ' + value.arch);
    const profile = snapshotProfile({
      arch: value.arch,
      family: value.family,
      primaryTile: value.primary_tile,
      bracketTile: value.bracket_tile,
      corbelTile: value.corbel_tile,
      archTile: value.arch_tile,
      beltTile: value.belt_tile,
      accentTile: value.accent_tile ?? null,
      accentLayer: value.accent_layer,
      mullionTile: value.mullion_tile,
      showFlowerBox: value.show_flower_box,
      timberFrame: value.timber_frame,
      ...(value.warm_tile ? { warmTile: value.warm_tile } : {}),
      slots: {
        ...openingSlots(value),
        canopy: {
          style: value.canopy.style,
          roofTile: value.canopy.roof_tile,
          trimTile: value.canopy.trim_tile,
          bracketTile: value.canopy.bracket_tile,
          projection: value.canopy.projection,
          accentTile: value.canopy.accent_tile ?? null,
          accentLayer: value.canopy.accent_layer,
        },
        crown: {
          eaveStyle: value.crown.eave_style,
          ridgeBeamTile: value.crown.ridge_beam_tile,
          finialTile: value.crown.finial_tile,
          eaveTile: value.crown.eave_tile,
          bracketTile: value.crown.bracket_tile,
          parapetStyle: value.crown.parapet_style,
          copingTile: value.crown.coping_tile,
          copingAccentTile: value.crown.coping_accent_tile,
        },
        details: {
          pipeTile: value.details.pipe_tile,
          pipeBracketTile: value.details.pipe_bracket_tile,
          sconceFrameTile: value.details.sconce_frame_tile,
          sconceGlowTile: value.details.sconce_glow_tile,
          ventFrameTile: value.details.vent_frame_tile,
          ventGrilleTile: value.details.vent_grille_tile,
        },
      },
    });
    validateHeader(profile);
    profiles.set(profile.arch, profile);
  }
  return { profiles: Object.freeze(Object.fromEntries(profiles)), roomProfiles, defaultArch };
}

function openingSlots(
  value: import('../../../project/stdlib/records').RecordEntry<'trim_profile'>['value'],
) {
  return {
    plinth: {
      style: value.plinth.style,
      tile: value.plinth.tile,
      capTile: value.plinth.cap_tile,
      depth: value.plinth.size[0],
      height: value.plinth.size[1],
      capHeight: value.plinth.cap_height,
      ...(value.plinth.reveal_tile ? { revealTile: value.plinth.reveal_tile } : {}),
    },
    frame: {
      alwaysCornerPilasters: value.frame.always_corner_pilasters,
      pilasterDepth: value.frame.pilaster_depth,
      primaryTile: value.frame.primary_tile,
      accentStyle: value.frame.accent_style,
      shoeTile: value.frame.shoe_tile,
      capitalTile: value.frame.capital_tile,
      accentTile: value.frame.accent_tile ?? null,
      accentLayer: value.frame.accent_layer,
      beltDepth: value.frame.belt_depth,
      beltHeight: value.frame.belt_height,
      beltTile: value.frame.belt_tile,
    },
    opening: {
      paneTile: value.opening.pane_tile,
      paneLayer: value.opening.pane_layer,
      headerStyle: value.opening.header_style,
      jambDepth: value.opening.jamb_depth,
      headerAccent: value.opening.header_accent,
      headerDepth: value.opening.header_depth,
      sillDepth: value.opening.sill_depth,
      recessDepth: value.opening.recess_depth,
      jambTile: value.opening.jamb_tile,
      headerTile: value.opening.header_tile,
      keystoneTile: value.opening.keystone_tile,
      sillTile: value.opening.sill_tile,
      mullionTile: value.opening.mullion_tile,
      archTile: value.opening.arch_tile,
      windowAccent: value.opening.window_accent,
      accentTile: value.opening.accent_tile ?? null,
      section: value.opening.section,
    },
  };
}

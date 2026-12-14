import type { GridState } from '../../../compiler/structure/tiles/blocks';
import { parseHexBytes } from '../../../textures/colorSpace';
import { isKnownTile } from '../tiles/tileSemantics';
import type { BlockRenderLayer } from '../tiles/blocks';
import type { StructureGrid } from '../contract';
import { type FacadeCraftSlots, type TrimArchKind } from './trimSlotPresets';
import { positiveWallCoordinate } from '../mesh/subvoxelTrim';
import { bracketArmInterval, headerSection } from './header';
import { SLOTS_BY_ARCH, applySlotOverrides } from './trimSlots';

type TrimFamily = 'medieval' | 'scifi' | 'modern' | 'industrial';

export interface TrimProfile {
  readonly arch: string;
  readonly family: TrimFamily;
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

const MEDIEVAL_PROFILE: TrimProfile = Object.freeze({
  arch: 'medieval',
  family: 'medieval',
  primaryTile: 'timber_trim',
  bracketTile: 'iron_flue',
  corbelTile: 'timber_trim',
  archTile: 'stone_bricks',
  beltTile: 'timber_trim',
  accentTile: 'iron_flue',
  accentLayer: 'opaque',
  mullionTile: 'timber_trim',
  showFlowerBox: true,
  slots: SLOTS_BY_ARCH.medieval,
});

const SCIFI_PROFILE: TrimProfile = Object.freeze({
  arch: 'scifi',
  family: 'scifi',
  primaryTile: 'scifi_rib',
  bracketTile: 'scifi_rib',
  corbelTile: 'scifi_rib',
  archTile: 'scifi_rib',
  beltTile: 'scifi_rib',
  accentTile: 'scifi_led_cyan',
  accentLayer: 'emissive',
  mullionTile: 'scifi_rib',
  showFlowerBox: false,
  slots: SLOTS_BY_ARCH.scifi,
});

const MODERN_PROFILE: TrimProfile = Object.freeze({
  arch: 'modern',
  family: 'modern',
  primaryTile: 'anodized_mullion',
  bracketTile: 'anodized_mullion',
  corbelTile: 'concrete_coping',
  archTile: 'concrete_coping',
  beltTile: 'concrete_coping',
  accentTile: 'anodized_mullion',
  accentLayer: 'opaque',
  mullionTile: 'anodized_mullion',
  showFlowerBox: false,
  slots: SLOTS_BY_ARCH.modern,
});

const INDUSTRIAL_PROFILE: TrimProfile = Object.freeze({
  arch: 'industrial',
  family: 'industrial',
  primaryTile: 'riveted_iron',
  bracketTile: 'riveted_iron',
  corbelTile: 'weathered_stone',
  archTile: 'weathered_stone',
  beltTile: 'riveted_iron',
  accentTile: 'weathered_stone',
  accentLayer: 'opaque',
  mullionTile: 'riveted_iron',
  showFlowerBox: false,
  slots: SLOTS_BY_ARCH.industrial,
});

const withSlots = (arch: TrimArchKind, base: TrimProfile): TrimProfile =>
  Object.freeze({ ...base, arch, slots: SLOTS_BY_ARCH[arch] });

const BUILTIN_PROFILES = {
  medieval: MEDIEVAL_PROFILE,
  fantasy: withSlots('fantasy', MEDIEVAL_PROFILE),
  rustic: withSlots('rustic', MEDIEVAL_PROFILE),
  japanese: withSlots('japanese', MEDIEVAL_PROFILE),
  nordic: withSlots('nordic', MEDIEVAL_PROFILE),
  desert: withSlots('desert', { ...MEDIEVAL_PROFILE, archTile: 'terracotta' }),
  scifi: SCIFI_PROFILE,
  modern: MODERN_PROFILE,
  dungeon: withSlots('dungeon', {
    ...INDUSTRIAL_PROFILE,
    primaryTile: 'weathered_stone',
    bracketTile: 'riveted_iron',
    mullionTile: 'riveted_iron',
  }),
  gothic: withSlots('gothic', {
    ...INDUSTRIAL_PROFILE,
    primaryTile: 'weathered_stone',
    bracketTile: 'riveted_iron',
    mullionTile: 'riveted_iron',
  }),
  industrial: INDUSTRIAL_PROFILE,
  postapoc: withSlots('postapoc', {
    ...INDUSTRIAL_PROFILE,
    primaryTile: 'rusted_iron',
    bracketTile: 'rusted_iron',
    beltTile: 'rusted_iron',
    mullionTile: 'rusted_iron',
  }),
} satisfies Record<TrimArchKind, TrimProfile>;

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
  const copy = { ...slots };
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
  readonly #profiles = new Map<string, TrimProfile>(Object.entries(BUILTIN_PROFILES));

  readonly #tileSources = new Map<string, string>();

  /** Bind custom material names to procedural surfaces for this registry only. */
  constructor(
    catalog: import('../../surface/surfaceLookup').SurfaceCatalog,
    profiles: readonly TrimProfile[],
    tileSources: Readonly<Record<string, string>> = {},
  ) {
    for (const [name, source] of Object.entries(tileSources)) {
      if (!name.trim() || isKnownTile(catalog, name) || !isKnownTile(catalog, source))
        throw new Error(`Invalid trim tile: ${name} -> ${source}`);
      this.#tileSources.set(name, source);
    }
    for (const input of profiles) {
      const profile = snapshotProfile(input);
      const id = profile.arch;
      if (!id.trim() || this.#profiles.has(id))
        throw new Error(`Invalid or duplicate trim profile: ${id}`);
      const tile = profile.slots.crown.eaveTile;
      if (!isKnownTile(catalog, this.tileSource(tile)))
        throw new Error(`Unknown crown tile: ${tile}`);
      const { paneTile, paneLayer } = profile.slots.opening;
      if (!isKnownTile(catalog, this.tileSource(paneTile)))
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

const DEFAULT_PROFILES = new TrimProfileRegistry({ id: 'builtin', surfaces: [] }, []);

/** Select a structure-wide default by arch. Room-specific DNA still takes precedence locally. */
export interface StructureTrimOptions {
  readonly arch?: string;
  readonly trimProfiles?: TrimProfileRegistry;
  readonly trimTile?: string;
}

export const resolveTrimProfile = (id: string, options?: TrimOverrides): TrimProfile => {
  const base = (options?.trimProfiles ?? DEFAULT_PROFILES).get(id);
  const explicit = options?.trimTile;
  const ledOverride =
    base.family === 'scifi' && isAmberHex(options?.accentHex) ? 'scifi_led_amber' : null;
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

const hasStateToken = (states: readonly GridState[], token: string): boolean =>
  states.some((s) => s.block.includes(token));

/** Infer architectural genre from grid block states when no interior DNA is declared. */
export const inferArchFromGridStates = (states: readonly GridState[]): TrimArchKind => {
  if (
    hasStateToken(states, 'cyan_concrete') ||
    hasStateToken(states, 'cyan_stained_glass') ||
    (hasStateToken(states, 'sea_lantern') && hasStateToken(states, 'light_gray_concrete'))
  ) {
    return 'scifi';
  }
  if (
    hasStateToken(states, 'smooth_quartz') ||
    hasStateToken(states, 'light_blue_stained_glass') ||
    (hasStateToken(states, 'light_gray_concrete') && hasStateToken(states, 'white_concrete'))
  ) {
    return 'modern';
  }
  if (hasStateToken(states, 'exposed_copper') || hasStateToken(states, 'weathered_copper')) {
    return 'industrial';
  }
  if (
    (hasStateToken(states, 'deepslate_bricks') || hasStateToken(states, 'deepslate_tiles')) &&
    !hasStateToken(states, 'planks') &&
    !hasStateToken(states, 'white_terracotta')
  ) {
    return 'dungeon';
  }
  return 'medieval';
};

export type GridInteriors = NonNullable<StructureGrid['interiors']>;

import { compareText } from '@ashfox/internal-contracts';
import { parseHexBytes } from '../../../textures/colorSpace';
import type { BlockRenderLayer } from '../tiles/blocks';
import type { StructureGrid } from '../contract';
import { type FacadeCraftSlots, type TrimArchKind } from './trimSlotPresets';
import { SLOTS_BY_ARCH, applySlotOverrides } from './trimSlots';

type TrimFamily = 'medieval' | 'scifi' | 'modern' | 'industrial';

export interface TrimProfile {
  readonly arch: TrimArchKind;
  readonly family: TrimFamily;
  readonly primaryTile: string;
  readonly bracketTile: string;
  readonly eaveTile: string;
  readonly corbelTile: string;
  readonly archTile: string;
  readonly beltTile: string;
  readonly accentTile: string | null;
  readonly accentLayer: BlockRenderLayer;
  readonly mullionTile: string;
  readonly pilasterDepth: number;
  readonly beltDepth: number;
  readonly beltHeight: number;
  readonly showFlowerBox: boolean;
  readonly alwaysCornerPilasters: boolean;
  readonly slots: FacadeCraftSlots;
}

const MEDIEVAL_PROFILE: TrimProfile = Object.freeze({
  arch: 'medieval',
  family: 'medieval',
  primaryTile: 'timber_trim',
  bracketTile: 'iron_flue',
  eaveTile: 'dark_oak_planks',
  corbelTile: 'timber_trim',
  archTile: 'stone_bricks',
  beltTile: 'timber_trim',
  accentTile: 'iron_flue',
  accentLayer: 'opaque',
  mullionTile: 'timber_trim',
  pilasterDepth: 2,
  beltDepth: 2.5,
  beltHeight: 3.5,
  showFlowerBox: true,
  alwaysCornerPilasters: false,
  slots: SLOTS_BY_ARCH.medieval,
});

const SCIFI_PROFILE: TrimProfile = Object.freeze({
  arch: 'scifi',
  family: 'scifi',
  primaryTile: 'scifi_rib',
  bracketTile: 'scifi_rib',
  eaveTile: 'scifi_rib',
  corbelTile: 'scifi_rib',
  archTile: 'scifi_rib',
  beltTile: 'scifi_rib',
  accentTile: 'scifi_led_cyan',
  accentLayer: 'emissive',
  mullionTile: 'scifi_rib',
  pilasterDepth: 2,
  beltDepth: 2.5,
  beltHeight: 3.5,
  showFlowerBox: false,
  alwaysCornerPilasters: true,
  slots: SLOTS_BY_ARCH.scifi,
});

const MODERN_PROFILE: TrimProfile = Object.freeze({
  arch: 'modern',
  family: 'modern',
  primaryTile: 'anodized_mullion',
  bracketTile: 'anodized_mullion',
  eaveTile: 'concrete_coping',
  corbelTile: 'concrete_coping',
  archTile: 'concrete_coping',
  beltTile: 'concrete_coping',
  accentTile: 'anodized_mullion',
  accentLayer: 'opaque',
  mullionTile: 'anodized_mullion',
  pilasterDepth: 1.5,
  beltDepth: 2.0,
  beltHeight: 2.5,
  showFlowerBox: false,
  alwaysCornerPilasters: true,
  slots: SLOTS_BY_ARCH.modern,
});

const INDUSTRIAL_PROFILE: TrimProfile = Object.freeze({
  arch: 'industrial',
  family: 'industrial',
  primaryTile: 'riveted_iron',
  bracketTile: 'riveted_iron',
  eaveTile: 'riveted_iron',
  corbelTile: 'weathered_stone',
  archTile: 'weathered_stone',
  beltTile: 'riveted_iron',
  accentTile: 'weathered_stone',
  accentLayer: 'opaque',
  mullionTile: 'riveted_iron',
  pilasterDepth: 2,
  beltDepth: 2.5,
  beltHeight: 3.5,
  showFlowerBox: false,
  alwaysCornerPilasters: true,
  slots: SLOTS_BY_ARCH.industrial,
});

const withSlots = (arch: TrimArchKind, base: TrimProfile): TrimProfile =>
  Object.freeze({ ...base, arch, slots: SLOTS_BY_ARCH[arch] });

const PROFILE_BY_ARCH: Readonly<Record<TrimArchKind, TrimProfile>> = {
  medieval: MEDIEVAL_PROFILE,
  fantasy: withSlots('fantasy', MEDIEVAL_PROFILE),
  rustic: withSlots('rustic', MEDIEVAL_PROFILE),
  japanese: withSlots('japanese', { ...MEDIEVAL_PROFILE, eaveTile: 'spruce_planks' }),
  nordic: withSlots('nordic', { ...MEDIEVAL_PROFILE, eaveTile: 'spruce_planks' }),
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
    eaveTile: 'rusted_iron',
    beltTile: 'rusted_iron',
    mullionTile: 'rusted_iron',
  }),
};

const isAmberHex = (hex: string | undefined): boolean => {
  const bytes = parseHexBytes(hex);
  return bytes !== null && bytes[0] > bytes[2] + 40;
};

/** Resolve a calibrated TrimProfile from DNA arch and optional explicit trim/accent overrides. */
export const resolveTrimProfile = (
  arch: TrimArchKind,
  options?: { readonly trimTile?: string; readonly accentHex?: string },
): TrimProfile => {
  const base = PROFILE_BY_ARCH[arch];
  const explicit = options?.trimTile;
  const ledOverride =
    base.family === 'scifi' && isAmberHex(options?.accentHex) ? 'scifi_led_amber' : base.accentTile;
  if (!explicit && ledOverride === base.accentTile) return base;
  return Object.freeze({
    ...base,
    ...(explicit
      ? {
          primaryTile: explicit,
          eaveTile: explicit,
          corbelTile: explicit,
          beltTile: explicit,
          mullionTile: explicit,
        }
      : {}),
    accentTile: ledOverride,
    slots: applySlotOverrides(base.slots, explicit, ledOverride, base.family === 'scifi'),
  });
};

const hasStateToken = (states: readonly string[], token: string): boolean =>
  states.some((s) => s.includes(token));

/** Infer architectural genre from grid block states when no interior DNA is declared. */
export const inferArchFromGridStates = (states: readonly string[]): TrimArchKind => {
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

/** Resolve the primary structure-level TrimProfile from grid interiors or inferred states. */
export const resolveStructureTrimProfile = (
  grid: StructureGrid,
  override?: { readonly arch?: TrimArchKind; readonly trimTile?: string },
): TrimProfile => {
  if (override?.arch) {
    return resolveTrimProfile(override.arch, { trimTile: override.trimTile });
  }
  const firstInterior = grid.interiors?.[0];
  if (firstInterior) {
    const arch = firstInterior.input.style_dna.arch;
    const archSpec = firstInterior.input.architecture;
    return resolveTrimProfile(arch, {
      trimTile: override?.trimTile ?? archSpec.trim_tile,
      accentHex: archSpec.strip_light_color ?? archSpec.accent_color,
    });
  }
  return resolveTrimProfile(inferArchFromGridStates(grid.states), {
    trimTile: override?.trimTile,
  });
};

interface CachedRoomTrim {
  readonly id: string;
  readonly x0: number;
  readonly y0: number;
  readonly z0: number;
  readonly x1: number;
  readonly y1: number;
  readonly z1: number;
  readonly profile: TrimProfile;
}

interface RoomTrimIndex {
  readonly rooms: readonly CachedRoomTrim[];
  readonly byRoomId: ReadonlyMap<string, TrimProfile>;
}

type GridInteriors = NonNullable<StructureGrid['interiors']>;

const ROOM_TRIM_CACHE = new WeakMap<GridInteriors, RoomTrimIndex>();

const buildRoomTrimIndex = (interiors: GridInteriors): RoomTrimIndex => {
  const rooms: CachedRoomTrim[] = [];
  const byRoomId = new Map<string, TrimProfile>();
  for (const room of interiors) {
    const archSpec = room.input.architecture;
    const profile = resolveTrimProfile(room.input.style_dna.arch, {
      trimTile: archSpec.trim_tile,
      accentHex: archSpec.strip_light_color ?? archSpec.accent_color,
    });
    const [x0, y0, z0] = room.input.bounds_from;
    const [x1, y1, z1] = room.input.bounds_to;
    rooms.push({ id: room.room_id, x0, y0, z0, x1, y1, z1, profile });
    if (!byRoomId.has(room.room_id)) byRoomId.set(room.room_id, profile);
  }
  // Within either exact or halo matches, the lowest room ID wins.
  rooms.sort((a, b) => compareText(a.id, b.id));
  return { rooms, byRoomId };
};

const getRoomTrimIndex = (interiors: GridInteriors): RoomTrimIndex => {
  let index = ROOM_TRIM_CACHE.get(interiors);
  if (!index) {
    index = buildRoomTrimIndex(interiors);
    ROOM_TRIM_CACHE.set(interiors, index);
  }
  return index;
};

/** Resolve the TrimProfile for a named room, falling back to structure profile. */
export const resolveRoomTrimProfile = (
  grid: StructureGrid,
  roomName: string,
  fallback: TrimProfile,
): TrimProfile => {
  const interiors = grid.interiors;
  if (!interiors || interiors.length === 0) return fallback;
  return getRoomTrimIndex(interiors).byRoomId.get(roomName) ?? fallback;
};

const containsCell = (r: CachedRoomTrim, x: number, y: number, z: number, margin: 0 | 1): boolean =>
  x >= r.x0 - margin &&
  x <= r.x1 + margin &&
  y >= r.y0 &&
  y <= r.y1 + margin &&
  z >= r.z0 - margin &&
  z <= r.z1 + margin;

/** Resolve the TrimProfile at a voxel cell coordinate from enclosing room interior or fallback. */
export const resolveTrimProfileAt = (
  grid: StructureGrid,
  x: number,
  y: number,
  z: number,
  fallback?: TrimProfile,
): TrimProfile => {
  const base = fallback ?? resolveStructureTrimProfile(grid);
  const interiors = grid.interiors;
  if (!interiors || interiors.length === 0) return base;
  const rooms = getRoomTrimIndex(interiors).rooms;
  let halo: TrimProfile | undefined;
  for (const room of rooms) {
    if (!containsCell(room, x, y, z, 1)) continue;
    if (containsCell(room, x, y, z, 0)) return room.profile;
    halo ??= room.profile;
  }
  return halo ?? base;
};

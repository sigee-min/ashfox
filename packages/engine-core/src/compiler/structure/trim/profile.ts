import type { RecordEntry, RecordRegistry } from '../../../project/stdlib/records';
import { parseHexRgbBytes } from '../../../textures/color';

export type TrimProfile = RecordEntry<'trim_profile'>['value'];
type SlotKey = 'plinth' | 'frame' | 'opening' | 'canopy' | 'crown' | 'details';
type SlotPatch = { readonly [K in SlotKey]?: Partial<TrimProfile[K]> };

export const EAVE_BOARDS: Readonly<
  Record<
    TrimProfile['crown']['eave_style'],
    { readonly depth: number; readonly bottom: number; readonly top: number }
  >
> = {
  sleek_fascia: { depth: 2.2, bottom: 3, top: 5.8 },
  dentil_course: { depth: 2, bottom: 3.5, top: 6 },
  armored_eave: { depth: 2, bottom: 2.8, top: 5.5 },
  rafter_tails: { depth: 1.8, bottom: 3.5, top: 5.5 },
};

export const headerSection = (o: TrimProfile['opening']) => {
  const [a, b] = o.section;
  if (!a || !b || o.section.length !== 2 || a[1] <= 0 || a[1] >= b[1])
    throw new RangeError('Expected two rising header section points');
  const depth = o.header_depth + a[0],
    cap = o.header_depth + b[0];
  if (!(depth > 0 && depth <= 8 && cap <= 9)) throw new RangeError('Invalid headerDepth section');
  return {
    depth,
    split: a[1],
    top: b[1],
    cap: o.header_style === 'beveled_frame' ? Math.max(1.2, cap) : cap,
    lower: o.header_style === 'cornice_hood' ? o.jamb_tile : o.header_tile,
    upper:
      o.header_style === 'cornice_hood' || o.header_style === 'keystone_arch'
        ? o.header_tile
        : o.keystone_tile,
  };
};

export const bracketArmInterval = (canopy: TrimProfile['canopy'], cap: number) =>
  canopy.style === 'flat_cantilever'
    ? { start: 0, end: Math.min(9, canopy.projection - 2) }
    : { start: cap, end: Math.min(9.5, canopy.projection - 2) };

const patchProfile = (
  base: TrimProfile,
  top: Partial<TrimProfile>,
  slots: SlotPatch,
): TrimProfile => {
  const next: Record<string, unknown> = { ...base, ...top };
  for (const [key, patch] of Object.entries(slots)) {
    if (patch) next[key] = Object.freeze({ ...base[key as SlotKey], ...patch });
  }
  return Object.freeze(next as TrimProfile);
};

const isAmberHex = (hex: string | undefined): boolean => {
  const bytes = parseHexRgbBytes(hex, true);
  return bytes !== null && bytes[0] > bytes[2] + 40;
};

// Half a block leaves room for the cap and the projecting canopy bracket.
const MAX_HEADER_DEPTH = 8;

export const resolveHeaderAccent = (profile: TrimProfile) => {
  const { opening } = profile;
  if (!opening.header_accent || opening.header_style !== 'beveled_frame' || !profile.accent_tile)
    return null;
  return {
    depth: opening.header_depth - 0.2,
    tile: profile.accent_tile,
    layer: profile.accent_layer,
  };
};

// South and east translate both endpoints, which can round distinct depths to the same coordinate.
const hasDepth = (start: number, end: number): boolean => 16 + start < 16 + end;

const validateHeader = (profile: TrimProfile): void => {
  const { opening, canopy } = profile;
  const depth = opening.header_depth;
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

/** Select a structure-wide default by arch. Room-specific DNA still takes precedence locally. */
export interface StructureTrimOptions {
  readonly arch?: string;
  readonly trimTile?: string;
}

export const resolveTrimProfile = (
  library: TrimLibrary,
  id: string,
  options?: { readonly trimTile?: string; readonly accentHex?: string },
): TrimProfile => {
  const base = Object.hasOwn(library.profiles, id) ? library.profiles[id] : undefined;
  if (!base) throw new Error('Unknown trim profile: ' + id);
  const explicit = options?.trimTile;
  const led = base.warm_tile && isAmberHex(options?.accentHex) ? base.warm_tile : undefined;
  if (!explicit && !led) return base;
  let next = explicit
    ? patchProfile(
        base,
        {
          primary_tile: explicit,
          corbel_tile: explicit,
          belt_tile: explicit,
          mullion_tile: explicit,
        },
        {
          frame: { primary_tile: explicit, belt_tile: explicit },
          opening: { jamb_tile: explicit, header_tile: explicit, mullion_tile: explicit },
          crown: { eave_tile: explicit },
        },
      )
    : base;
  if (led) {
    next = patchProfile(
      next,
      { accent_tile: led },
      {
        opening: { pane_tile: led, pane_layer: 'emissive' },
        plinth: { reveal_tile: led },
        frame: { accent_tile: led },
        canopy: { accent_tile: led },
        crown: { finial_tile: led, coping_accent_tile: led },
        details: { sconce_glow_tile: led },
      },
    );
  }
  return next;
};

export interface TrimLibrary {
  readonly profiles: Readonly<Record<string, TrimProfile>>;
  readonly roomProfiles: Readonly<Record<string, string>>;
  readonly defaultArch: string | undefined;
}

export function readTrimProfiles(
  records: RecordRegistry,
  defaultArch: string | undefined,
  roomProfiles: Readonly<Record<string, string>>,
): TrimLibrary {
  const profiles = new Map<string, TrimProfile>();
  for (const { value } of records.all('trim_profile')) {
    if (profiles.has(value.arch)) throw new Error('Duplicate trim profile: ' + value.arch);
    validateHeader(value);
    profiles.set(value.arch, value);
  }
  return { profiles: Object.freeze(Object.fromEntries(profiles)), roomProfiles, defaultArch };
}

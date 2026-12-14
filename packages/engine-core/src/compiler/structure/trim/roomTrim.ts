import { compareText } from '@ashfox/internal-contracts';
import type { StructureGrid } from '../contract';
import { type StructureTrimOptions, type TrimProfile, resolveTrimProfile } from './trimProfile';

/** Resolve the primary structure-level TrimProfile from grid interiors or inferred states. */
export const resolveStructureTrimProfile = (
  grid: StructureGrid,
  override?: StructureTrimOptions,
): TrimProfile => {
  const interior = override?.arch === undefined ? grid.interiors?.[0]?.input : undefined;
  const spec = interior?.architecture;
  const arch = override?.arch ?? grid.style ?? interior?.style_dna.arch ?? grid.trim.defaultArch;
  if (!arch) throw new Error('No default structure style');
  return resolveTrimProfile(grid.trim, arch, {
    trimProfiles: override?.trimProfiles,
    trimTile: override?.trimTile ?? spec?.trim_tile,
    accentHex: spec?.strip_light_color ?? spec?.accent_color,
  });
};

type GridInteriors = NonNullable<StructureGrid['interiors']>;
interface CachedRoomTrim {
  readonly id: string;
  readonly from: readonly [number, number, number];
  readonly to: readonly [number, number, number];
  readonly profile: TrimProfile;
}

interface RoomTrimIndex {
  readonly buckets: ReadonlyMap<string, readonly CachedRoomTrim[]>;
  readonly byRoomId: ReadonlyMap<string, TrimProfile>;
}

const ROOM_TRIM_CACHE = new WeakMap<GridInteriors, RoomTrimIndex>();

// Index coarse voxel blocks so large rooms need no per-cell entries.
const block = (coordinate: number): number => Math.floor(coordinate / 8);
const blockKey = (x: number, y: number, z: number) => `${x}:${y}:${z}`;

const indexRoom = (buckets: Map<string, CachedRoomTrim[]>, room: CachedRoomTrim): void => {
  const [x0, y0, z0] = room.from;
  const [x1, y1, z1] = room.to;
  // The one-cell halo extends above the room but never below its floor.
  for (let y = block(y0); y <= block(y1 + 1); y++) {
    for (let z = block(z0 - 1); z <= block(z1 + 1); z++) {
      for (let x = block(x0 - 1); x <= block(x1 + 1); x++) {
        const key = blockKey(x, y, z);
        const bucket = buckets.get(key);
        if (bucket) bucket.push(room);
        else buckets.set(key, [room]);
      }
    }
  }
};

const buildRoomTrimIndex = (
  interiors: GridInteriors,
  trim: StructureGrid['trim'],
): RoomTrimIndex => {
  const rooms: CachedRoomTrim[] = [];
  const byRoomId = new Map<string, TrimProfile>();
  for (const room of interiors) {
    const archSpec = room.input.architecture;
    const profile = resolveTrimProfile(trim, room.input.style_dna.arch, {
      trimTile: archSpec.trim_tile,
      accentHex: archSpec.strip_light_color ?? archSpec.accent_color,
    });
    rooms.push({
      id: room.room_id,
      from: room.input.bounds_from,
      to: room.input.bounds_to,
      profile,
    });
    if (!byRoomId.has(room.room_id)) byRoomId.set(room.room_id, profile);
  }
  // Within either exact or halo matches, the lowest room ID wins.
  rooms.sort((a, b) => compareText(a.id, b.id));
  const buckets = new Map<string, CachedRoomTrim[]>();
  for (const room of rooms) indexRoom(buckets, room);
  return { buckets, byRoomId };
};

const getRoomTrimIndex = (interiors: GridInteriors, trim: StructureGrid['trim']): RoomTrimIndex => {
  let index = ROOM_TRIM_CACHE.get(interiors);
  if (!index) {
    index = buildRoomTrimIndex(interiors, trim);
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
  return getRoomTrimIndex(interiors, grid.trim).byRoomId.get(roomName) ?? fallback;
};

const containsCell = (r: CachedRoomTrim, x: number, y: number, z: number, margin: 0 | 1): boolean =>
  x >= r.from[0] - margin &&
  x <= r.to[0] + margin &&
  y >= r.from[1] &&
  y <= r.to[1] + margin &&
  z >= r.from[2] - margin &&
  z <= r.to[2] + margin;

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
  const rooms = getRoomTrimIndex(interiors, grid.trim).buckets.get(
    blockKey(block(x), block(y), block(z)),
  );
  if (!rooms) return base;
  let halo: TrimProfile | undefined;
  for (const room of rooms) {
    if (!containsCell(room, x, y, z, 1)) continue;
    if (containsCell(room, x, y, z, 0)) return room.profile;
    halo ??= room.profile;
  }
  return halo ?? base;
};

import { type LocalBoxSpec } from '../mesh/shapes';
import { buildBottomStairMask, buildMaskByPredicate, type MeshCtx } from '../mesh/batch';
import { OPPOSITE } from '../spatial';
import { compareText } from '@ashfox/internal-contracts';
import type { Vec3 } from '../../../model/identity';
import { type CardinalFacing } from '../../../project/structure/contract';
import type { StructureGrid } from '../contract';
import { CARDINALS, OUTWARD, nativeVoxelAt } from '../spatial';
import type { BlockDescriptor } from '../tiles';
import { resolveTrimProfile, type StructureTrimOptions, type TrimProfile } from './profile';

export type V3 = readonly [number, number, number];

export type TrimBoxEmitter = (
  pos: V3,
  sample: V3,
  spec: LocalBoxSpec,
  tile: string,
  skipMask: number,
) => number;

export interface TrimOrientedQuad {
  readonly v0: Vec3;
  readonly v1: Vec3;
  readonly v2: Vec3;
  readonly v3: Vec3;
  readonly normal: Vec3;
  readonly uvs: readonly number[];
}

export type TrimStrutEmitter = (
  tile: string,
  quads: readonly TrimOrientedQuad[],
  sample: V3,
  direction: CardinalFacing,
) => number;

export interface TrimCtx {
  readonly ctx: Pick<MeshCtx, 'grid' | 'descriptors' | 'maxY' | 'parsedStates'>;
  readonly emitStrut: TrimStrutEmitter;
  readonly emitBox: TrimBoxEmitter;
  readonly profile: TrimProfile;
}

export type Span = { min: number; max: number };

type Slice = Map<number, Span>;

type StairLayer = {
  readonly cells: V3[];
  readonly rows: FaceRows;
};

type FaceRows = Map<CardinalFacing, Map<number, number[]>>;

export type PlinthFaces = Map<number, FaceRows>;

export interface RoofCandidates {
  readonly slopes: Map<CardinalFacing, Map<number, Slice>>;
  readonly stairs: Map<number, StairLayer>;
  readonly bricks: V3[];
}

function bucket<K, V>(map: Map<K, V>, key: K, create: () => V): V {
  const existing = map.get(key);
  if (existing !== undefined) return existing;
  const value = create();
  map.set(key, value);
  return value;
}

export const orderedRows = <V>(map: ReadonlyMap<number, V>) => [...map].sort(([a], [b]) => a - b);

function addFlank(slices: Map<number, Slice>, v: number, y: number, u: number, maxY: number) {
  const rows = bucket(slices, v, () => new Map<number, Span>());
  for (let row = Math.max(1, y - 1); row <= Math.min(y, maxY - 2); row++) {
    const span = rows.get(row);
    if (!span) rows.set(row, { min: u, max: u });
    else {
      span.min = Math.min(span.min, u);
      span.max = Math.max(span.max, u);
    }
  }
}

// A flank can sit on the wall or one cell outward, at row height or one above.
function addSlope(index: RoofCandidates, ctx: TrimCtx['ctx'], x: number, y: number, z: number) {
  const [w, , d] = ctx.grid.size;
  for (const dir of CARDINALS) {
    const [ox, oz] = OUTWARD[dir];
    const v = oz ? z : x;
    const u = oz ? x : z;
    const inside = v - (oz || ox);
    const slices = bucket(index.slopes, dir, () => new Map<number, Slice>());
    addFlank(slices, v, y, u, ctx.maxY);
    if (inside >= 0 && inside < (oz ? d : w)) addFlank(slices, inside, y, u, ctx.maxY);
  }
}

function addStair(index: RoofCandidates, dir: CardinalFacing, x: number, y: number, z: number) {
  const layer = bucket(index.stairs, y, (): StairLayer => ({
    cells: [],
    rows: new Map(),
  }));
  layer.cells.push([x, y, z]);
  const rows = bucket(layer.rows, dir, () => new Map<number, number[]>());
  const ax = OUTWARD[dir][1] !== 0;
  bucket(rows, ax ? z : x, (): number[] => []).push(ax ? x : z);
}

const isSlope = (shape: BlockDescriptor['shape']) => shape === 'stair' || shape === 'slab';

// Only occupancy transitions can expose a face. In ascending z,x order both
// horizontal and vertical lists are already sorted along the wall.
function addFace(layer: FaceRows, dir: CardinalFacing, v: number, u: number) {
  const rows = bucket(layer, dir, () => new Map<number, number[]>());
  bucket(rows, v, (): number[] => []).push(u);
}

function indexEdges(layer: FaceRows, grid: TrimCtx['ctx']['grid'], i: number, solid: boolean) {
  const [w, , d] = grid.size;
  const x = i % w,
    z = Math.floor(i / w) % d;
  const left = x > 0 && grid.voxels[i - 1]! > 0;
  const north = z > 0 && grid.voxels[i - w]! > 0;
  if (left !== solid) addFace(layer, solid ? 'west' : 'east', x - Number(left), z);
  if (north !== solid) addFace(layer, solid ? 'north' : 'south', z - Number(north), x);
  if (solid && x === w - 1) addFace(layer, 'east', x, z);
  if (solid && z === d - 1) addFace(layer, 'south', z, x);
}

function visitLayers(
  grid: TrimCtx['ctx']['grid'],
  plinth: PlinthFaces,
  plane: number,
  limit: number,
  roof: boolean,
  addRoof: (i: number, y: number, state: number) => void,
) {
  // Preserve ascending y,z,x for bargeboards, chimney caps and each stair run.
  for (let y = 0; y < limit; y++) {
    const layer = plinth.get(y);
    const includeRoof = roof && y > 0;
    if (!layer && !includeRoof) continue;
    for (let i = y * plane; i < (y + 1) * plane; i++) {
      const state = grid.voxels[i]!;
      if (layer) indexEdges(layer, grid, i, state > 0);
      if (includeRoof) addRoof(i, y, state);
    }
  }
}

export function indexTrimCandidates(
  ctx: TrimCtx['ctx'],
): RoofCandidates & { readonly plinth: PlinthFaces } {
  const plinth: PlinthFaces = new Map();
  for (const { from } of ctx.grid.rooms) plinth.set(from[1], new Map());
  const index: RoofCandidates = {
    slopes: new Map(),
    stairs: new Map(),
    bricks: [],
  };
  const { grid, descriptors, parsedStates, maxY } = ctx;
  const slopes = buildMaskByPredicate(descriptors, (d) => isSlope(d.shape));
  const bricks = buildMaskByPredicate(descriptors, (d) => d.shape === 'full' && d.chimney);
  const roof = slopes.includes(1) || bricks.includes(1);
  const stairs = buildBottomStairMask(descriptors, parsedStates);
  const [w, h, d] = grid.size;
  const plane = w * d;
  const limit = Math.min(maxY, h);
  const addRoof = (i: number, y: number, state: number) => {
    if (grid.customTags[i] !== null || (!slopes[state] && !bricks[state])) return;
    const x = i % w;
    const z = Math.floor(i / w) % d;
    if (slopes[state]) addSlope(index, ctx, x, y, z);
    if (stairs[state]) addStair(index, OPPOSITE[parsedStates[state]!.facing], x, y, z);
    if (bricks[state] && y >= 3 && y < limit - 1) index.bricks.push([x, y, z]);
  };
  visitLayers(grid, plinth, plane, limit, roof, addRoof);
  return { ...index, plinth };
}

const isSlopeAt = (t: TrimCtx, x: number, y: number, z: number): boolean => {
  const st = nativeVoxelAt(t.ctx.grid, x, y, z);
  if (st <= 0) return false;
  const shape = t.ctx.descriptors[st]?.shape;
  return shape !== undefined && isSlope(shape);
};

export const hasRoofSlopeFlank = (
  t: TrimCtx,
  ax: boolean,
  v: number,
  ov: number,
  u: number,
  y: number,
): boolean => {
  const x = ax ? u : v;
  const z = ax ? v : u;
  if (isSlopeAt(t, x, y, z) || isSlopeAt(t, x, y + 1, z)) return true;
  const ox = ax ? u : v + ov;
  const oz = ax ? v + ov : u;
  return isSlopeAt(t, ox, y, oz) || isSlopeAt(t, ox, y + 1, oz);
};

/** Resolve the primary structure-level TrimProfile from the selected or default style. */
export const resolveStructureTrimProfile = (
  grid: StructureGrid,
  override?: StructureTrimOptions,
): TrimProfile => {
  const interior = override?.arch === undefined ? grid.interiors?.[0]?.input : undefined;
  const spec = interior?.architecture;
  const arch = override?.arch ?? grid.trim.defaultArch;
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

const ROOM_TRIM_CACHE = new WeakMap<StructureGrid, RoomTrimIndex>();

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
    const profile = resolveTrimProfile(trim, trim.roomProfiles[room.input.style_dna.arch]!, {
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

const getRoomTrimIndex = (grid: StructureGrid, interiors: GridInteriors): RoomTrimIndex => {
  let index = ROOM_TRIM_CACHE.get(grid);
  if (!index) {
    index = buildRoomTrimIndex(interiors, grid.trim);
    ROOM_TRIM_CACHE.set(grid, index);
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
  return getRoomTrimIndex(grid, interiors).byRoomId.get(roomName) ?? fallback;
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
  const rooms = getRoomTrimIndex(grid, interiors).buckets.get(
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

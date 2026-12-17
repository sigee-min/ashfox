import { compareText } from '@ashfox/internal-contracts';
import type { Vec3 } from '../../../model/identity';
import { CUBE_FACE_FRAMES, mapCubeFaces } from '../../../model/scene';
import { MAX_STRUCTURE_DIM, type CardinalFacing } from '../../../project/structure/contract';
import type { StructureGrid, StructureRoomMeta } from '../contract';
import { isInteriorRoomAirCell } from '../interior/volume';
import { writeSpecBoxUv } from '../mesh/atlas';
import {
  buildBottomStairMask,
  buildMaskByPredicate,
  computeFaceShade,
  emitRuns,
  pushOrientedQuad,
  pushQuad,
  SHARED_FACE_SHADE,
  writeSpecBoxBounds,
  type MeshCtx,
  type NonFullScratch,
} from '../mesh/lighting';
import {
  corbelStepSpecs,
  isSolidOpaqueAt,
  isTimberRoom,
  isTrueAirAt,
  openingSpan,
  pilasterSpecs,
  writeOutwardBoxSpec,
  writeStripSpec,
  type LocalBoxSpec,
} from '../mesh/subvoxel';
import {
  CARDINALS,
  DIRS6,
  OPPOSITE,
  OUTWARD,
  isOpeningCell,
  nativeVoxelAt,
  voxelAt,
} from '../spatial';
import { packVoxelKey, type BlockDescriptor, type BlockRenderLayer } from '../tiles';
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

export const DIR_BIT = mapCubeFaces((dir) => CUBE_FACE_FRAMES[dir].bit);

const STRIP_SCRATCH: {
  from: [number, number, number];
  to: [number, number, number];
  tileOverride?: string;
  layer?: BlockRenderLayer;
} = { from: [0, 0, 0], to: [0, 0, 0] };

export type StripSpec = readonly [
  number,
  number,
  number,
  number,
  number,
  string,
  number?,
  BlockRenderLayer?,
];

export const trimSolid = (t: TrimCtx, x: number, y: number, z: number): boolean =>
  isSolidOpaqueAt(t.ctx.grid, t.ctx.descriptors, x, y, z);

export const trimAir = (t: TrimCtx, x: number, y: number, z: number): boolean =>
  isTrueAirAt(t.ctx.grid, t.ctx.descriptors, x, y, z);

export const trimVox = (t: TrimCtx, x: number, y: number, z: number): number =>
  voxelAt(t.ctx.grid, x, y, z);

const SUB_BOX_SCRATCH: {
  from: [number, number, number];
  to: [number, number, number];
} = { from: [0, 0, 0], to: [0, 0, 0] };

const SUB_FROM: [number, number, number] = [0, 0, 0];

const SUB_TO: [number, number, number] = [0, 0, 0];

const SUB_COLORS: number[] = new Array<number>(12).fill(1);

const bilerpCornerColor = (src: readonly number[], u: number, v: number, ch: number): number =>
  (src[ch]! * (1 - u) + src[3 + ch]! * u) * (1 - v) +
  (src[9 + ch]! * (1 - u) + src[6 + ch]! * u) * v;

const writeSubQuadColors = (
  src: readonly number[],
  dir: (typeof DIRS6)[number],
  a: 0 | 1 | 2,
  b: 0 | 1 | 2,
  fa0: number,
  fa1: number,
  fb0: number,
  fb1: number,
): void => {
  const tbl = CUBE_FACE_FRAMES[dir].corners;
  const flipA = tbl[a]! === 1;
  const flipB = tbl[b]! === 1;
  for (let c = 0; c < 4; c += 1) {
    const pa = tbl[c * 3 + a] ? fa1 : fa0;
    const pb = tbl[c * 3 + b] ? fb1 : fb0;
    const u = flipA ? 1 - pa : pa;
    const v = flipB ? 1 - pb : pb;
    const base = c * 3;
    SUB_COLORS[base] = bilerpCornerColor(src, u, v, 0);
    SUB_COLORS[base + 1] = bilerpCornerColor(src, u, v, 1);
    SUB_COLORS[base + 2] = bilerpCornerColor(src, u, v, 2);
  }
};

// A belt can wrap around both ends of a full-width wall.
const MAX_TRIM_SEGMENTS = MAX_STRUCTURE_DIM + 2;

const splitTrimAxis = (min16: number, max16: number): readonly (readonly [number, number])[] => {
  const span = max16 - min16;
  if (!Number.isFinite(span) || span <= 0 || span > MAX_TRIM_SEGMENTS * 16 + 1e-6)
    throw new RangeError('Invalid trim subdivision span');
  if (span <= 16 + 1e-6) return [[min16, max16]];
  const out: [number, number][] = [];
  let cur = min16;
  while (cur < max16 - 1e-6) {
    const next = Math.min(max16, (Math.floor((cur + 1e-6) / 16) + 1) * 16);
    if (next <= cur) throw new RangeError('Trim subdivision failed to advance');
    if (out.length >= MAX_TRIM_SEGMENTS) throw new RangeError('Trim subdivision budget exceeded');
    if (next - cur > 1e-6) out.push([cur, next]);
    cur = next;
  }
  return out;
};

const emitSubdividedTrimFace = (
  batch: ReturnType<MeshCtx['batches']['get']>,
  dir: (typeof DIRS6)[number],
  pos: V3,
  spec: LocalBoxSpec,
  hw: number,
  hd: number,
  uvs: number[],
  colors: readonly number[],
  flip: boolean,
): number => {
  const [, a, b] = CUBE_FACE_FRAMES[dir].axes;
  const [minA, spanA] = [spec.from[a], spec.to[a] - spec.from[a]];
  const [minB, spanB] = [spec.from[b], spec.to[b] - spec.from[b]];
  const uSegs = splitTrimAxis(minA, spec.to[a]);
  const vSegs = splitTrimAxis(minB, spec.to[b]);
  SUB_BOX_SCRATCH.from[0] = spec.from[0];
  SUB_BOX_SCRATCH.from[1] = spec.from[1];
  SUB_BOX_SCRATCH.from[2] = spec.from[2];
  SUB_BOX_SCRATCH.to[0] = spec.to[0];
  SUB_BOX_SCRATCH.to[1] = spec.to[1];
  SUB_BOX_SCRATCH.to[2] = spec.to[2];
  let count = 0;
  for (const [a0, a1] of uSegs) {
    SUB_BOX_SCRATCH.from[a] = a0;
    SUB_BOX_SCRATCH.to[a] = a1;
    const [fa0, fa1] = spanA > 1e-6 ? [(a0 - minA) / spanA, (a1 - minA) / spanA] : [0, 1];
    for (const [b0, b1] of vSegs) {
      SUB_BOX_SCRATCH.from[b] = b0;
      SUB_BOX_SCRATCH.to[b] = b1;
      const [fb0, fb1] = spanB > 1e-6 ? [(b0 - minB) / spanB, (b1 - minB) / spanB] : [0, 1];
      writeSpecBoxBounds(SUB_FROM, SUB_TO, pos, SUB_BOX_SCRATCH, hw, hd);
      writeSpecBoxUv(dir, SUB_BOX_SCRATCH, uvs);
      writeSubQuadColors(colors, dir, a, b, fa0, fa1, fb0, fb1);
      pushQuad(batch, dir, SUB_FROM, SUB_TO, uvs, SUB_COLORS, flip);
      count += 1;
    }
  }
  return count;
};

export const emitTrimBox = (
  t: TrimCtx,
  pos: V3,
  smp: V3,
  spec: LocalBoxSpec,
  skipMask = 0,
): number => {
  return pos[1] < 0 || pos[1] >= t.ctx.maxY
    ? 0
    : t.emitBox(
        pos,
        smp,
        spec,
        spec.tileOverride ?? t.profile.primaryTile,
        skipMask | (spec.skipMask ?? 0),
      );
};

export const emitStructureTrimBox = (
  ctx: MeshCtx,
  scratch: NonFullScratch,
  pos: V3,
  smp: V3,
  spec: LocalBoxSpec,
  tile: string,
  skipMask: number,
): number => {
  const [w, _h, d] = ctx.grid.size;
  const [hw, hd] = [w / 2, d / 2];
  writeSpecBoxBounds(scratch.from, scratch.to, pos, spec, hw, hd);
  const layer = spec.layer ?? 'opaque';
  const batch = ctx.batches.get(layer, tile);
  const { grid, descriptors, lighting, maxY } = ctx;
  let count = 0;
  for (const dir of DIRS6) {
    if ((skipMask & CUBE_FACE_FRAMES[dir].bit) !== 0) continue;
    const shade = computeFaceShade(
      grid,
      descriptors,
      lighting,
      smp[0],
      smp[1],
      smp[2],
      dir,
      layer === 'emissive',
      maxY,
      false,
      scratch.colors,
      SHARED_FACE_SHADE,
    );
    const [, a, b] = CUBE_FACE_FRAMES[dir].axes;
    if (spec.to[a] - spec.from[a] > 16 + 1e-6 || spec.to[b] - spec.from[b] > 16 + 1e-6) {
      count += emitSubdividedTrimFace(
        batch,
        dir,
        pos,
        spec,
        hw,
        hd,
        scratch.uvs,
        shade.colors,
        shade.flip,
      );
      continue;
    }
    writeSpecBoxUv(dir, spec, scratch.uvs);
    pushQuad(batch, dir, scratch.from, scratch.to, scratch.uvs, shade.colors, shade.flip);
    count += 1;
  }
  return count;
};

export const emitTrimSpecs = (
  t: TrimCtx,
  p: V3,
  specs: readonly LocalBoxSpec[],
  skip = 0,
  smp: V3 = p,
): number =>
  p[1] < 0 || p[1] >= t.ctx.maxY
    ? 0
    : specs.reduce((n, s) => n + emitTrimBox(t, p, smp, s, skip), 0);

type OutBoxSpec = readonly [
  number,
  number,
  number,
  number,
  number,
  number,
  string,
  number?,
  BlockRenderLayer?,
];

export const emitOutwardBox = (
  t: TrimCtx,
  pos: V3,
  dir: CardinalFacing,
  s: OutBoxSpec,
  smp?: V3,
): number => {
  const [ox, oz] = OUTWARD[dir];
  writeOutwardBoxSpec(
    STRIP_SCRATCH,
    dir,
    s[0],
    s[1],
    s[2],
    s[3],
    s[4],
    s[5],
    s[6],
    s[8] ?? 'opaque',
  );
  const sPos = smp ?? ([pos[0] + ox, pos[1], pos[2] + oz] as const);
  return emitTrimBox(t, pos, sPos, STRIP_SCRATCH, s[7] ?? 0);
};

export const emitTrimStrip = (
  t: TrimCtx,
  pos: V3,
  dir: CardinalFacing,
  s: StripSpec,
  smp?: V3,
): number => {
  const [ox, oz] = OUTWARD[dir];
  writeStripSpec(STRIP_SCRATCH, dir, s[0], s[1], s[2], s[3], s[4], s[5], s[7] ?? 'opaque');
  const sPos = smp ?? ([pos[0] + ox, pos[1], pos[2] + oz] as const);
  return emitTrimBox(t, pos, sPos, STRIP_SCRATCH, DIR_BIT[OPPOSITE[dir]] | (s[6] ?? 0));
};

const scanTrimDirRows = (
  w: number,
  d: number,
  fn: (dir: CardinalFacing, ax: boolean, v: number, uMax: number) => number,
): number => {
  let count = 0;
  for (const dir of CARDINALS) {
    const ax = CUBE_FACE_FRAMES[dir].axes[0] === 2;
    for (let v = 0; v < (ax ? d : w); v += 1) count += fn(dir, ax, v, ax ? w : d);
  }
  return count;
};

const isPlinthFace = (
  t: TrimCtx,
  x: number,
  y: number,
  z: number,
  ox: number,
  oz: number,
  seen: Set<number>,
): boolean =>
  !seen.has(packVoxelKey(x, y, z)) &&
  trimSolid(t, x, y, z) &&
  !isInteriorRoomAirCell(t.ctx.grid, x + ox, y, z + oz);

const cornerWrapExt = (
  t: TrimCtx,
  x: number,
  y: number,
  z: number,
  ox: number,
  dz: -1 | 1,
  depth: number,
): number => (trimVox(t, x, y, z + dz) <= 0 && trimVox(t, x + ox, y, z + dz) <= 0 ? depth : 0);

const emitPlinthUpperCourse = (
  t: TrimCtx,
  pos: V3,
  dir: CardinalFacing,
  uStart: number,
  uEnd: number,
  prof: TrimProfile,
  smp: V3,
): number => {
  const p = prof.slots.plinth;
  const backSkip = DIR_BIT[OPPOSITE[dir]];
  const isReveal = p.style === 'shadow_reveal';
  const capD = isReveal ? Math.max(0.8, p.depth - 0.5) : p.depth + 0.5;
  const capTile = isReveal ? (p.revealTile ?? p.capTile) : p.capTile;
  let count = emitOutwardBox(
    t,
    pos,
    dir,
    [0, capD, uStart, uEnd, p.height, p.height + p.capHeight, capTile, backSkip | DIR_BIT.down],
    smp,
  );
  if (p.style === 'armored_skirt' && p.revealTile) {
    const layer = prof.accentLayer;
    const strip: [number, number, number, number, number, number, string, number, typeof layer] = [
      p.depth,
      p.depth + 0.35,
      uStart,
      uEnd,
      p.height - 2.2,
      p.height - 1.0,
      p.revealTile,
      backSkip,
      layer,
    ];
    count += emitOutwardBox(t, pos, dir, strip, smp);
  }
  return count;
};

const emitPlinthSpan = (
  t: TrimCtx,
  pos: V3,
  dir: CardinalFacing,
  uStart: number,
  uEnd: number,
  prof: TrimProfile,
  smp: V3,
): number => {
  const p = prof.slots.plinth;
  const skip = DIR_BIT[OPPOSITE[dir]] | (pos[1] === 0 ? DIR_BIT.down : 0);
  const toe =
    p.style === 'stepped_masonry'
      ? emitOutwardBox(t, pos, dir, [0, p.depth + 0.85, uStart, uEnd, 0, 3.6, p.tile, skip], smp)
      : 0;
  return (
    toe +
    emitOutwardBox(t, pos, dir, [0, p.depth, uStart, uEnd, 0, p.height, p.tile, skip], smp) +
    emitPlinthUpperCourse(t, pos, dir, uStart, uEnd, prof, smp)
  );
};

const emitPlinthDirRow = (
  t: TrimCtx,
  dir: CardinalFacing,
  y: number,
  v: number,
  offsets: readonly number[],
  uMin: number,
  uMax: number,
  seen: Set<number>,
  prof: TrimProfile,
): number => {
  const ax = dir === 'north' || dir === 'south';
  const [ox, oz] = OUTWARD[dir];
  const at = (u: number): V3 => [ax ? u : v, y, ax ? v : u];
  const allowed = (u: number) => isPlinthFace(t, at(u)[0], y, at(u)[2], ox, oz, seen);
  return visitFaceRuns(offsets, uMin, uMax, allowed, (u0, u1) => {
    for (let u = u0; u <= u1; u += 1) {
      const c = at(u);
      seen.add(packVoxelKey(c[0], y, c[2]));
    }
    const p0 = at(u0);
    const p1 = at(u1);
    const mid = at(Math.floor((u0 + u1) / 2));
    const d = prof.slots.plinth.depth;
    const ext0 = ax ? 0 : cornerWrapExt(t, p0[0], y, p0[2], ox, -1, d);
    const ext1 = ax ? 0 : cornerWrapExt(t, p1[0], y, p1[2], ox, 1, d);
    return emitPlinthSpan(t, p0, dir, -ext0, (u1 - u0 + 1) * 16 + ext1, prof, [
      mid[0] + ox,
      y,
      mid[2] + oz,
    ]);
  });
};

function visitFaceRuns(
  offsets: readonly number[],
  uMin: number,
  uMax: number,
  allowed: (u: number) => boolean,
  emit: (u0: number, u1: number) => number,
) {
  let count = 0;
  for (let i = firstOffset(offsets, uMin); i < offsets.length; i++) {
    const u0 = offsets[i]!;
    if (u0 > uMax) break;
    if (!allowed(u0)) continue;
    let u1 = u0;
    while (u1 < uMax && offsets[i + 1] === u1 + 1 && allowed(u1 + 1)) {
      i++;
      u1++;
    }
    count += emit(u0, u1);
  }
  return count;
}

function firstOffset(offsets: readonly number[], u: number) {
  let lo = 0,
    hi = offsets.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid]! < u) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const emitRoomPlinth = (
  t: TrimCtx,
  room: StructureRoomMeta,
  faces: PlinthFaces,
  seen: readonly Set<number>[],
): number => {
  const y = room.from[1];
  if (!room.enclosed || y < 0 || y >= t.ctx.maxY) return 0;
  const prof = resolveRoomTrimProfile(t.ctx.grid, room.name, t.profile);
  let count = 0;
  for (let dirIdx = 0; dirIdx < CARDINALS.length; dirIdx += 1) {
    const dir = CARDINALS[dirIdx]!;
    const ax = dir === 'north' || dir === 'south';
    const [vMin, vMax] = ax ? [room.from[2], room.to[2]] : [room.from[0], room.to[0]];
    const [uMin, uMax] = ax ? [room.from[0], room.to[0]] : [room.from[2], room.to[2]];
    const rows = faces.get(y)?.get(dir);
    if (!rows) continue;
    for (let v = vMin; v <= vMax; v += 1) {
      const offsets = rows.get(v);
      if (offsets)
        count += emitPlinthDirRow(t, dir, y, v, offsets, uMin, uMax, seen[dirIdx]!, prof);
    }
  }
  return count;
};

/** Emit ground-level perimeter foundation plinth courses around enclosed rooms. */
export const emitPlinthCourses = (t: TrimCtx, faces: PlinthFaces): number => {
  const seen = CARDINALS.map(() => new Set<number>());
  let count = 0;
  for (const room of t.ctx.grid.rooms) {
    count += emitRoomPlinth(t, room, faces, seen);
  }
  return count;
};

export const isExposedWall = (
  t: TrimCtx,
  x: number,
  y: number,
  z: number,
  ox: number,
  oz: number,
): boolean =>
  trimSolid(t, x, y, z) &&
  trimAir(t, x + ox, y, z + oz) &&
  trimVox(t, x + ox, y, z + oz) <= 0 &&
  !isInteriorRoomAirCell(t.ctx.grid, x + ox, y, z + oz) &&
  !isOpeningCell(t.ctx.grid.openings, x, y, z);

const emitCornerQuoinPair = (
  t: TrimCtx,
  cx: number,
  y: number,
  cz: number,
  dir: CardinalFacing,
  isFirstEdge: boolean,
  longRun: boolean,
  tileId: string,
): number => {
  const [ox, oz] = OUTWARD[dir];
  if (!isExposedWall(t, cx, y, cz, ox, oz)) return 0;
  const backSkip = DIR_BIT[OPPOSITE[dir]];
  const longW = longRun ? 10.5 : 6.0;
  const [u0, u1] = isFirstEdge ? [0, longW] : [16 - longW, 16];
  const smp: V3 = [cx + ox, y, cz + oz];
  return (
    emitOutwardBox(t, [cx, y, cz], dir, [0, 1.5, u0, u1, 0.5, 7.5, tileId, backSkip], smp) +
    emitOutwardBox(
      t,
      [cx, y, cz],
      dir,
      [
        0,
        1.5,
        isFirstEdge ? 0 : 16 - (longRun ? 6.0 : 10.5),
        isFirstEdge ? (longRun ? 6.0 : 10.5) : 16,
        8.5,
        15.5,
        tileId,
        backSkip,
      ],
      smp,
    )
  );
};

const emitRoomQuoinCorner = (
  t: TrimCtx,
  r: StructureRoomMeta,
  cx: number,
  cz: number,
  xDir: CardinalFacing,
  zDir: CardinalFacing,
  tileId: string,
): number => {
  const yStart = r.from[1] + 1;
  const yEnd = Math.min(r.to[1] - 1, t.ctx.maxY - 1);
  let count = 0;
  for (let y = yStart; y <= yEnd; y += 1) {
    const longZ = (y - yStart) % 2 === 0;
    count += emitCornerQuoinPair(t, cx, y, cz, zDir, cx === r.from[0], longZ, tileId);
    count += emitCornerQuoinPair(t, cx, y, cz, xDir, cz === r.from[2], !longZ, tileId);
  }
  return count;
};

/** Emit alternating stepped stone corner quoins on masonry/non-pilastered enclosed rooms. */
export const emitCornerQuoins = (t: TrimCtx): number => {
  let count = 0;
  const seen = new Set<number>();
  for (const r of t.ctx.grid.rooms) {
    if (!r.enclosed || r.shape === 'octagon') continue;
    const prof = resolveRoomTrimProfile(t.ctx.grid, r.name, t.profile);
    if (prof.slots.frame.alwaysCornerPilasters || isTimberRoom(t.ctx.grid, t.ctx.descriptors, r)) {
      continue;
    }
    const tileId = prof.slots.opening.keystoneTile;
    const corners: readonly [number, number, CardinalFacing, CardinalFacing][] = [
      [r.from[0], r.from[2], 'west', 'north'],
      [r.to[0], r.from[2], 'east', 'north'],
      [r.from[0], r.to[2], 'west', 'south'],
      [r.to[0], r.to[2], 'east', 'south'],
    ];
    for (const [cx, cz, xDir, zDir] of corners) {
      const key = packVoxelKey(cx, r.from[1], cz);
      if (seen.has(key)) continue;
      seen.add(key);
      count += emitRoomQuoinCorner(t, r, cx, cz, xDir, zDir, tileId);
    }
  }
  return count;
};

const emitDownspoutCol = (
  t: TrimCtx,
  cx: number,
  cz: number,
  dir: CardinalFacing,
  u0: number,
  u1: number,
  room: StructureRoomMeta,
  prof: TrimProfile,
): number => {
  const [ox, oz] = OUTWARD[dir];
  const yStart = room.from[1] + 1;
  const yEnd = Math.min(room.to[1], t.ctx.maxY - 1);
  if (yEnd - yStart < 1) return 0;
  const a = prof.slots.details;
  const backSkip = DIR_BIT[OPPOSITE[dir]];
  return emitRuns(
    yStart,
    yEnd + 1,
    (y) =>
      trimSolid(t, cx, y, cz) &&
      trimVox(t, cx + ox, y, cz + oz) <= 0 &&
      !isInteriorRoomAirCell(t.ctx.grid, cx + ox, y, cz + oz) &&
      !isOpeningCell(t.ctx.grid.openings, cx, y, cz),
    (y0, y1) => {
      if (y1 - y0 < 1) return 0;
      const h16 = (y1 - y0 + 1) * 16;
      const pos: V3 = [cx, y0, cz];
      const smp: V3 = [cx + ox, Math.floor((y0 + y1) / 2), cz + oz];
      return (
        emitOutwardBox(t, pos, dir, [0, 1.5, u0, u1, 0, h16, a.pipeTile, backSkip], smp) +
        emitOutwardBox(
          t,
          pos,
          dir,
          [1.5, 2.4, u0 - 0.3, u1 + 0.3, h16 - 3, h16, a.pipeBracketTile, backSkip],
          smp,
        ) +
        emitOutwardBox(
          t,
          pos,
          dir,
          [1.5, 2.6, u0 - 0.2, u1 + 0.2, 0, 2.5, a.pipeBracketTile, backSkip],
          smp,
        )
      );
    },
  );
};

const emitCornerDownspouts = (t: TrimCtx): number => {
  const seen = new Set<number>();
  let count = 0;
  for (const r of t.ctx.grid.rooms) {
    if (!r.enclosed || r.shape === 'octagon') continue;
    const prof = resolveRoomTrimProfile(t.ctx.grid, r.name, t.profile);
    const corners: readonly [number, number, CardinalFacing, number, number][] = [
      [r.from[0], r.from[2], 'north', 5.8, 7.6],
      [r.to[0], r.to[2], 'south', 8.4, 10.2],
    ];
    for (const [cx, cz, dir, u0, u1] of corners) {
      const key = packVoxelKey(cx, r.from[1], cz);
      if (seen.has(key)) continue;
      seen.add(key);
      count += emitDownspoutCol(t, cx, cz, dir, u0, u1, r, prof);
    }
  }
  return count;
};

const emitSingleSconce = (
  t: TrimCtx,
  fx: number,
  y: number,
  fz: number,
  wall: CardinalFacing,
  prof: TrimProfile,
): number => {
  const [ox, oz] = OUTWARD[wall];
  if (!trimSolid(t, fx, y, fz) || trimVox(t, fx + ox, y, fz + oz) > 0) return 0;
  if (isInteriorRoomAirCell(t.ctx.grid, fx + ox, y, fz + oz)) return 0;
  if (isOpeningCell(t.ctx.grid.openings, fx, y, fz)) return 0;
  const a = prof.slots.details;
  const pos: V3 = [fx, y, fz];
  const backSkip = DIR_BIT[OPPOSITE[wall]];
  return (
    emitOutwardBox(t, pos, wall, [0, 0.8, 6.5, 9.5, 6.0, 11.0, a.sconceFrameTile, backSkip]) +
    emitOutwardBox(t, pos, wall, [0.8, 3.2, 7.4, 8.6, 9.2, 10.6, a.sconceFrameTile, backSkip]) +
    emitOutwardBox(t, pos, wall, [2.0, 5.0, 6.4, 9.6, 10.6, 12.0, a.sconceFrameTile]) +
    emitOutwardBox(t, pos, wall, [2.0, 5.0, 6.4, 9.6, 4.6, 5.8, a.sconceFrameTile]) +
    emitOutwardBox(t, pos, wall, [
      2.3,
      4.7,
      6.8,
      9.2,
      5.8,
      10.6,
      a.sconceGlowTile,
      DIR_BIT.up | DIR_BIT.down,
      'emissive',
    ])
  );
};

const emitEntrySconces = (t: TrimCtx): number => {
  let count = 0;
  for (const op of t.ctx.grid.openings) {
    if (op.kind !== 'door') continue;
    const y = op.to[1];
    if (y < 0 || y >= t.ctx.maxY) continue;
    const prof = resolveRoomTrimProfile(t.ctx.grid, op.room, t.profile);
    const { tx, tz } = openingSpan(op);
    count += emitSingleSconce(t, op.from[0] - tx, y, op.from[2] - tz, op.wall, prof);
    count += emitSingleSconce(t, op.to[0] + tx, y, op.to[2] + tz, op.wall, prof);
  }
  return count;
};

const emitVentGrille = (
  t: TrimCtx,
  pos: V3,
  dir: CardinalFacing,
  dBase: number,
  prof: TrimProfile,
): number => {
  const a = prof.slots.details;
  const backSkip = DIR_BIT[OPPOSITE[dir]];
  return (
    emitOutwardBox(t, pos, dir, [
      dBase,
      dBase + 0.7,
      4.5,
      11.5,
      2.2,
      6.2,
      a.ventFrameTile,
      backSkip,
    ]) +
    emitOutwardBox(t, pos, dir, [
      dBase + 0.7,
      dBase + 1.0,
      5.2,
      10.8,
      2.9,
      3.7,
      a.ventGrilleTile,
      backSkip,
    ]) +
    emitOutwardBox(t, pos, dir, [
      dBase + 0.7,
      dBase + 1.0,
      5.2,
      10.8,
      4.5,
      5.3,
      a.ventGrilleTile,
      backSkip,
    ])
  );
};

const canPlaceFoundationVent = (
  t: TrimCtx,
  cx: number,
  y: number,
  cz: number,
  ox: number,
  oz: number,
  seen: Set<number>,
): boolean => {
  const key = packVoxelKey(cx, y, cz);
  if (seen.has(key)) return false;
  if (!trimSolid(t, cx, y, cz) || trimVox(t, cx + ox, y, cz + oz) > 0) return false;
  if (isInteriorRoomAirCell(t.ctx.grid, cx + ox, y, cz + oz)) return false;
  return !isOpeningCell(t.ctx.grid.openings, cx, y + 1, cz);
};

const emitDirFoundationVents = (
  t: TrimCtx,
  r: StructureRoomMeta,
  dir: CardinalFacing,
  dBase: number,
  prof: TrimProfile,
  seen: Set<number>,
): number => {
  const y = r.from[1];
  const ax = dir === 'north' || dir === 'south';
  const [ox, oz] = OUTWARD[dir];
  const fixed =
    dir === 'north' ? r.from[2] : dir === 'south' ? r.to[2] : dir === 'west' ? r.from[0] : r.to[0];
  const [uMin, uMax] = ax ? [r.from[0], r.to[0]] : [r.from[2], r.to[2]];
  let count = 0;
  for (let u = uMin + 2; u <= uMax - 2; u += 4) {
    const [cx, cz] = [ax ? u : fixed, ax ? fixed : u];
    if (!canPlaceFoundationVent(t, cx, y, cz, ox, oz, seen)) continue;
    seen.add(packVoxelKey(cx, y, cz));
    count += emitVentGrille(t, [cx, y, cz], dir, dBase, prof);
  }
  return count;
};

const emitRoomFoundationVents = (t: TrimCtx, r: StructureRoomMeta, seen: Set<number>): number => {
  const y = r.from[1];
  if (!r.enclosed || r.shape === 'octagon' || y < 0 || y >= t.ctx.maxY) return 0;
  const prof = resolveRoomTrimProfile(t.ctx.grid, r.name, t.profile);
  const dBase = prof.slots.plinth.depth;
  let count = 0;
  for (const dir of CARDINALS) {
    count += emitDirFoundationVents(t, r, dir, dBase, prof, seen);
  }
  return count;
};

/** Emit corner downspouts/conduit pipes, door-flanking sconces, and foundation vents. */
export const emitFacadeAccents = (t: TrimCtx): number => {
  const ventSeen = new Set<number>();
  let count = emitCornerDownspouts(t) + emitEntrySconces(t);
  for (const r of t.ctx.grid.rooms) {
    count += emitRoomFoundationVents(t, r, ventSeen);
  }
  return count;
};

const emitPilasterRunBoxes = (
  t: TrimCtx,
  pos: V3,
  smp: V3,
  ox: -1 | 1,
  oz: -1 | 1,
  yLo: number,
  yHi: number,
  depth: number,
  tileId: string,
  capMask: number,
): number => {
  if (yHi <= yLo) return 0;
  const specs = pilasterSpecs(ox, oz, tileId, depth);
  const skips = [
    DIR_BIT[ox < 0 ? 'east' : 'west'] | capMask,
    DIR_BIT[oz < 0 ? 'south' : 'north'] | DIR_BIT[ox < 0 ? 'west' : 'east'] | capMask,
  ];
  return specs.reduce(
    (n, s, i) =>
      n +
      emitTrimBox(
        t,
        pos,
        smp,
        {
          ...s,
          from: [s.from[0], yLo, s.from[2]],
          to: [s.to[0], yHi, s.to[2]],
        },
        skips[i]!,
      ),
    0,
  );
};

const emitPilasterVerticalFin = (
  t: TrimCtx,
  pos: V3,
  smp: V3,
  ox: -1 | 1,
  oz: -1 | 1,
  shaftLo: number,
  shaftHi: number,
  prof: TrimProfile,
): number => {
  const f = prof.slots.frame;
  if (!f.accentTile || shaftHi <= shaftLo) return 0;
  const d = f.pilasterDepth;
  const isConduit = f.accentStyle === 'conduit_seam';
  const [px, pz] = isConduit
    ? [ox < 0 ? -d - 0.45 : 16, oz < 0 ? -d - 0.45 : 16]
    : [ox < 0 ? -d - 0.35 : 15.2, oz < 0 ? -d - 0.35 : 15.2];
  const size = isConduit ? 0.45 : 0.8 + d * 0.2;
  const spec: LocalBoxSpec = {
    from: [px, shaftLo, pz],
    to: [px + size, shaftHi, pz + size],
    layer: f.accentLayer,
    tileOverride: f.accentTile,
  };
  return emitTrimBox(t, pos, smp, spec, DIR_BIT.up | DIR_BIT.down);
};

const emitPilasterStyleDetail = (
  t: TrimCtx,
  pos: V3,
  smp: V3,
  ox: -1 | 1,
  oz: -1 | 1,
  shaftLo: number,
  shaftHi: number,
  isTop: boolean,
  prof: TrimProfile,
): number => {
  const f = prof.slots.frame;
  if (f.accentStyle === 'conduit_seam' || f.accentStyle === 'anodized_reveal') {
    return emitPilasterVerticalFin(t, pos, smp, ox, oz, shaftLo, shaftHi, prof);
  }
  if (!isTop || shaftHi - shaftLo < 4) return 0;
  const extra = f.accentStyle === 'tie_beam_cap' ? 0.8 : 0.35;
  const h = f.accentStyle === 'tie_beam_cap' ? 2.6 : 2.2;
  return emitPilasterRunBoxes(
    t,
    pos,
    smp,
    ox,
    oz,
    shaftHi - h,
    shaftHi,
    f.pilasterDepth + extra,
    f.capitalTile,
    DIR_BIT.up,
  );
};

const emitPilasterSegment = (
  t: TrimCtx,
  room: StructureRoomMeta,
  cx: number,
  cz: number,
  y0: number,
  y1: number,
  ox: -1 | 1,
  oz: -1 | 1,
  beltSet: ReadonlySet<number>,
  prof: TrimProfile,
): number => {
  const f = prof.slots.frame;
  const p = prof.slots.plinth;
  const h16 = (y1 - y0 + 1) * 16;
  const pos: V3 = [cx, y0, cz];
  const smp: V3 = [cx + ox, Math.floor((y0 + y1) / 2), cz + oz];
  const downCap = y0 === 0 || trimSolid(t, cx, y0 - 1, cz) ? DIR_BIT.down : 0;
  const upCap = y1 + 1 >= t.ctx.maxY || trimSolid(t, cx, y1 + 1, cz) ? DIR_BIT.up : 0;
  const isBase = y0 === room.from[1];
  const isTop = y1 === Math.min(room.to[1], t.ctx.maxY - 1);
  const shoeH = isBase
    ? Math.min(13, p.height + p.capHeight + 1.5)
    : beltSet.has(y0)
      ? f.beltHeight
      : 0;
  const shoeD = Math.max(f.pilasterDepth + 0.7, p.depth + 0.7);
  const capLo = isTop ? Math.max(shoeH, h16 - 4) : h16;
  let count = 0;
  if (isBase && shoeH > 0) {
    count += emitPilasterRunBoxes(t, pos, smp, ox, oz, 0, shoeH, shoeD, f.shoeTile, downCap);
  }
  count += emitPilasterRunBoxes(
    t,
    pos,
    smp,
    ox,
    oz,
    shoeH,
    capLo,
    f.pilasterDepth,
    f.primaryTile,
    (shoeH > 0 ? DIR_BIT.down : downCap) | (isTop ? DIR_BIT.up : upCap),
  );
  if (isTop && capLo < h16) {
    count += emitPilasterRunBoxes(
      t,
      pos,
      smp,
      ox,
      oz,
      capLo,
      h16,
      f.pilasterDepth + 0.6,
      f.capitalTile,
      upCap,
    );
  }
  return count + emitPilasterStyleDetail(t, pos, smp, ox, oz, shoeH, capLo, isTop, prof);
};

const emitPilasterCol = (
  t: TrimCtx,
  room: StructureRoomMeta,
  cx: number,
  cz: number,
  ox: -1 | 1,
  oz: -1 | 1,
  seen: Set<number>,
  beltSet: ReadonlySet<number>,
  prof: TrimProfile,
): number => {
  const yEnd = Math.min(room.to[1], t.ctx.maxY - 1);
  const ok = (y: number) =>
    !seen.has(packVoxelKey(cx, y, cz)) &&
    trimSolid(t, cx, y, cz) &&
    trimAir(t, cx + ox, y, cz) &&
    trimAir(t, cx, y, cz + oz);
  return emitRuns(room.from[1], yEnd + 1, ok, (y0, y1) => {
    for (let k = y0; k <= y1; k += 1) seen.add(packVoxelKey(cx, k, cz));
    return emitPilasterSegment(t, room, cx, cz, y0, y1, ox, oz, beltSet, prof);
  });
};

export const emitCornerPilasters = (t: TrimCtx, beltSet: ReadonlySet<number>): number => {
  let count = 0;
  const seen = new Set<number>();
  for (const r of t.ctx.grid.rooms) {
    // The paired strips require two perpendicular walls meeting at a box corner.
    if (!r.enclosed || r.shape === 'octagon') continue;
    const prof = resolveRoomTrimProfile(t.ctx.grid, r.name, t.profile);
    if (!prof.slots.frame.alwaysCornerPilasters && !isTimberRoom(t.ctx.grid, t.ctx.descriptors, r))
      continue;
    const xs: readonly [number, -1 | 1][] = [
      [r.from[0], -1],
      [r.to[0], 1],
    ];
    const zs: readonly [number, -1 | 1][] = [
      [r.from[2], -1],
      [r.to[2], 1],
    ];
    for (const [cx, ox] of xs)
      for (const [cz, oz] of zs)
        count += emitPilasterCol(t, r, cx, cz, ox, oz, seen, beltSet, prof);
  }
  return count;
};

const emitBeltRun = (
  t: TrimCtx,
  dir: CardinalFacing,
  ax: boolean,
  y: number,
  fixed: number,
  uMax: number,
) => {
  const [ox, oz] = OUTWARD[dir];
  const at = (u: number): V3 => [ax ? u : fixed, y, ax ? fixed : u];
  const section = (u0: number, u1: number, prof: TrimProfile) => {
    const m = at(Math.floor((u0 + u1) / 2));

    const f = prof.slots.frame;
    const smp: V3 = [m[0] + ox, y, m[2] + oz];
    const wrapStart = ax && trimAir(t, u0 - 1, y, fixed) && trimAir(t, u0 - 1, y, fixed + oz);
    const wrapEnd = ax && trimAir(t, u1 + 1, y, fixed) && trimAir(t, u1 + 1, y, fixed + oz);
    const uStart = wrapStart ? -f.beltDepth : 0;
    const uEnd = (u1 - u0 + 1) * 16 + (wrapEnd ? f.beltDepth : 0);
    const main = emitTrimStrip(
      t,
      at(u0),
      dir,
      [f.beltDepth, uStart, uEnd, 0, f.beltHeight, f.beltTile],
      smp,
    );
    if (f.accentStyle === 'conduit_seam' && f.accentTile) {
      return (
        main +
        emitTrimStrip(
          t,
          at(u0),
          dir,
          [f.beltDepth + 0.3, uStart, uEnd, 1.2, 2.2, f.accentTile, 0, f.accentLayer],
          smp,
        )
      );
    }
    return main;
  };
  return emitRuns(
    0,
    uMax,
    (u) => trimSolid(t, at(u)[0], y, at(u)[2]) && trimAir(t, at(u)[0] + ox, y, at(u)[2] + oz),
    (start, end) => splitTrimRun(t, at, start, end, 'frame', section),
  );
};

export const emitFloorBeltCourses = (t: TrimCtx, beltLevels: readonly number[]): number => {
  const [w, _h, d] = t.ctx.grid.size;
  let count = 0;
  for (const y of beltLevels) {
    if (y <= 0 || y >= t.ctx.maxY) continue;
    count += scanTrimDirRows(w, d, (dir, ax, v, uMax) => emitBeltRun(t, dir, ax, y, v, uMax));
  }
  return count;
};

const emitCorbelCell = (t: TrimCtx, x: number, y: number, z: number): number => {
  const vy = y - 1;
  if ((x + z) % 3 !== 0 || !trimSolid(t, x, y, z) || trimVox(t, x, vy, z) > 0) return 0;
  if (isInteriorRoomAirCell(t.ctx.grid, x, vy, z) || isOpeningCell(t.ctx.grid.openings, x, vy, z))
    return 0;
  const dir = CARDINALS.find((c) => trimSolid(t, x - OUTWARD[c][0], vy, z - OUTWARD[c][1]));
  if (!dir) return 0;
  const prof = resolveTrimProfileAt(t.ctx.grid, x, y, z, t.profile);
  const specs = corbelStepSpecs(dir, prof.corbelTile, prof.bracketTile);
  return emitTrimSpecs(t, [x, vy, z], specs, DIR_BIT[OPPOSITE[dir]] | DIR_BIT.up);
};

export const emitJettyCorbels = (t: TrimCtx): number => {
  const [w, _h, d] = t.ctx.grid.size;
  const ySet = new Set<number>();
  for (const f of t.ctx.grid.floors) if (f.y > 0) ySet.add(f.y);
  for (const r of t.ctx.grid.rooms) if (r.from[1] > 0) ySet.add(r.from[1]);
  let count = 0;
  for (const y of ySet) {
    if (y - 1 < 0 || y - 1 >= t.ctx.maxY) continue;
    for (let z = 0; z < d; z += 1)
      for (let x = 0; x < w; x += 1) count += emitCorbelCell(t, x, y, z);
  }
  return count;
};

export const structureStrutEmitter =
  (ctx: MeshCtx, scratch: NonFullScratch): TrimStrutEmitter =>
  (tile, quads, [x, y, z], dir) => {
    const shade = computeFaceShade(
      ctx.grid,
      ctx.descriptors,
      ctx.lighting,
      x,
      y,
      z,
      dir,
      false,
      ctx.maxY,
      false,
      scratch.colors,
      SHARED_FACE_SHADE,
    );
    const batch = ctx.batches.get('opaque', tile);
    for (const q of quads) {
      pushOrientedQuad(batch, q.v0, q.v1, q.v2, q.v3, q.normal, q.uvs, shade.colors);
    }
    return quads.length;
  };

/** Emit all data-driven facade craft trim layers plus framing, quoins, gable windows, eaves, and crowns. */

export const splitTrimRun = (
  t: TrimCtx,
  at: (u: number) => V3,
  start: number,
  end: number,
  slot: 'frame' | 'crown',
  emit: (lo: number, hi: number, prof: TrimProfile) => number,
): number => {
  const profileAt = (u: number) => resolveTrimProfileAt(t.ctx.grid, ...at(u), t.profile);
  let count = 0,
    lo = start,
    profile = profileAt(start);
  for (let u = start + 1; u <= end; u++) {
    const next = profileAt(u);
    const current = profile.slots[slot];
    const candidate = next.slots[slot];
    if (
      current === candidate ||
      Object.keys(current).every((key) => Reflect.get(current, key) === Reflect.get(candidate, key))
    )
      continue;
    count += emit(lo, u - 1, profile);
    profile = next;
    lo = u;
  }
  return count + emit(lo, end, profile);
};

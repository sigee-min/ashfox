/**
 * ARAY 2, the ray section of a 64 m tile. All integers are little endian.
 * Header: "ARAY", u16 version, u16 edge, u32 section bytes, i32 tile x,z,
 * i32 inclusive min/max brick y, u32 count. Each record in strict y,z,x order:
 * i32 y, u8 local z*8+x, u8 flags, u16 palette size n. No padding or references
 * to other records. Cells run x fastest, then y, then z.
 *
 * 1..32 distinct tuples: n pairs of RGBA8 (albedo/occupancy then emission/radius)
 * in first-use order followed by 512 indices, ceil(log2 n) bits each, low bit
 * first. Thus a uniform brick is one tuple with no indices. Beyond 32 tuples
 * n=0 names two literal planes of 512 RGBA8 each in the same channel order.
 */
import { WORLD_PART_MAX_BYTES } from '../worldDelivery.ts';
import { VOXEL_RAY_BRICK_SIZE, VOXEL_RAY_CELL_COUNT } from './constants.ts';

export const ARAY_WIRE = {
  magic: 0x59415241,
  version: 2,
  headerBytes: 32,
  recordBytes: 8,
  maxPalette: 32,
} as const;
const { headerBytes: HEADER, recordBytes: RECORD, maxPalette: LIMIT } = ARAY_WIRE;
const PLANE = VOXEL_RAY_CELL_COUNT * 4;
const SIDE = 64 / VOXEL_RAY_BRICK_SIZE;
const width = (n: number) => 32 - Math.clz32(n - 1);
const sizeOf = (n: number) => (n ? n * 8 + width(n) * (VOXEL_RAY_CELL_COUNT / 8) : PLANE * 2);
const signed = (n: number) => (n | 0) === n;
const invalid = (what: string): never => {
  throw new Error('Voxel ray payload: ' + what);
};

export interface VoxelRayBrick {
  readonly bx: number;
  readonly by: number;
  readonly bz: number;
  readonly flags: number;
  /** Packed RGBA8 `[r, g, b, occ]` in linear space, `512 * 4` bytes. */
  readonly albedoOcc: Uint8Array;
  /** Packed RGBA8 `[er, eg, eb, emitterRadiusNorm]` in linear space / scale, `512 * 4` bytes. */
  readonly emissiveRad: Uint8Array;
}

export interface VoxelRayChunkPayload {
  readonly cx: number;
  readonly cz: number;
  readonly minBy: number;
  readonly maxBy: number;
  readonly bricks: readonly VoxelRayBrick[];
}

export const createVoxelRayBrick = (bx: number, by: number, bz: number): VoxelRayBrick => ({
  bx: Math.trunc(bx),
  by: Math.trunc(by),
  bz: Math.trunc(bz),
  flags: 0,
  albedoOcc: new Uint8Array(VOXEL_RAY_CELL_COUNT * 4),
  emissiveRad: new Uint8Array(VOXEL_RAY_CELL_COUNT * 4),
});

type Bounds = Omit<VoxelRayChunkPayload, 'bricks'>;

const checkBounds = ({ cx, cz, minBy, maxBy }: Bounds, count: number) => {
  if (![cx * SIDE, cz * SIDE, minBy, maxBy].every(signed) || maxBy < minBy) invalid('bounds');
  // A finest pack fits one delivery part. Keep its decoded ray planes within that budget.
  if (count > (maxBy - minBy + 1) * SIDE * SIDE || count * 2 * PLANE > WORLD_PART_MAX_BYTES)
    invalid('count');
};

const orderOf = (bounds: Bounds, by: number, local: number, flags: number, previous: number) => {
  const order = (by - bounds.minBy) * SIDE * SIDE + local;
  if (
    !signed(by) ||
    by < bounds.minBy ||
    by > bounds.maxBy ||
    local >= SIDE * SIDE ||
    order <= previous ||
    !signed(flags) ||
    flags < 1 ||
    flags > 3
  )
    invalid('brick coordinates, order or flags');
  return order;
};

const words = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.length);

// Stop at the 33rd tuple. Bounded search avoids hashing or allocating keys for noisy input.
const paletteIndex = (palette: DataView, n: number, a: number, e: number) => {
  for (let i = 0; i < n; i++) {
    if (palette.getUint32(i * 8) === a && palette.getUint32(i * 8 + 4) === e) return i;
  }
  return n;
};

const encodeRecord = (b: VoxelRayBrick, local: number, palette: DataView, indices: Uint8Array) => {
  const a = words(b.albedoOcc),
    e = words(b.emissiveRad);
  let n = 0;
  for (let i = 0; i < indices.length; i++) {
    const colour = a.getUint32(i * 4),
      glow = e.getUint32(i * 4);
    const index = paletteIndex(palette, n, colour, glow);
    if (index === n) {
      if (n === LIMIT) {
        n = 0;
        break;
      }
      palette.setUint32(n * 8, colour);
      palette.setUint32(n * 8 + 4, glow);
      n++;
    }
    indices[i] = index;
  }
  const bytes = new Uint8Array(RECORD + (n ? sizeOf(n) : 0));
  const view = words(bytes);
  view.setInt32(0, b.by, true);
  bytes[4] = local;
  bytes[5] = b.flags;
  view.setUint16(6, n, true);
  bytes.set(new Uint8Array(palette.buffer, 0, n * 8), RECORD);
  let off = RECORD + n * 8;
  if (n > 1) {
    const bits = width(n);
    let pending = 0,
      shift = 0;
    for (const index of indices) {
      pending |= index << shift;
      shift += bits;
      if (shift >= 8) {
        bytes[off++] = pending;
        pending >>>= 8;
        shift -= 8;
      }
    }
  }
  return bytes;
};

export const encodeVoxelRayPayload = (
  cx: number,
  cz: number,
  minBy: number,
  maxBy: number,
  bricks: readonly VoxelRayBrick[],
): Uint8Array => {
  const bounds = { cx, cz, minBy, maxBy };
  checkBounds(bounds, bricks.length);
  let previous = -1;
  const records: Uint8Array[] = [];
  const indices = new Uint8Array(VOXEL_RAY_CELL_COUNT);
  const palette = new DataView(new ArrayBuffer(LIMIT * 8));
  for (const b of bricks) {
    const x = b.bx - cx * SIDE,
      z = b.bz - cz * SIDE;
    if (!signed(x) || !signed(z) || x < 0 || x >= SIDE || z < 0 || z >= SIDE)
      invalid('outside tile');
    if (b.albedoOcc.length !== PLANE || b.emissiveRad.length !== PLANE) invalid('channels');
    const local = z * SIDE + x;
    previous = orderOf(bounds, b.by, local, b.flags, previous);
    const bytes = encodeRecord(b, local, palette, indices);
    records.push(bytes);
    if (bytes.length === RECORD) records.push(b.albedoOcc, b.emissiveRad);
  }
  const length = records.reduce<number>((total, record) => total + record.length, HEADER);
  if (length > WORLD_PART_MAX_BYTES) invalid('section size');
  const bytes = new Uint8Array(length);
  const view = words(bytes);
  view.setUint32(0, ARAY_WIRE.magic, true);
  view.setUint16(4, ARAY_WIRE.version, true);
  view.setUint16(6, VOXEL_RAY_BRICK_SIZE, true);
  view.setUint32(8, length, true);
  view.setInt32(12, cx, true);
  view.setInt32(16, cz, true);
  view.setInt32(20, minBy, true);
  view.setInt32(24, maxBy, true);
  view.setUint32(28, bricks.length, true);
  let off = HEADER;
  for (const record of records) {
    bytes.set(record, off);
    off += record.length;
  }
  return bytes;
};

const readHeader = (view: DataView, expected?: Partial<Pick<Bounds, 'cx' | 'cz'>>) => {
  if (
    view.byteLength < HEADER ||
    view.byteLength > WORLD_PART_MAX_BYTES ||
    view.getUint32(0, true) !== ARAY_WIRE.magic ||
    view.getUint16(4, true) !== ARAY_WIRE.version ||
    view.getUint16(6, true) !== VOXEL_RAY_BRICK_SIZE ||
    view.getUint32(8, true) !== view.byteLength
  )
    invalid('header');
  const cx = view.getInt32(12, true),
    cz = view.getInt32(16, true);
  if (
    (expected?.cx !== undefined && cx !== expected.cx) ||
    (expected?.cz !== undefined && cz !== expected.cz)
  )
    invalid('tile');
  const bounds = { cx, cz, minBy: view.getInt32(20, true), maxBy: view.getInt32(24, true) };
  const count = view.getUint32(28, true);
  checkBounds(bounds, count);
  if (HEADER + count * (RECORD + 8) > view.byteLength) invalid('truncated records');
  return { bounds, count };
};

const indexAt = (view: DataView, start: number, i: number, bits: number) => {
  const bit = i * bits,
    off = start + (bit >> 3),
    shift = bit & 7;
  const code = shift + bits > 8 ? view.getUint16(off, true) : view.getUint8(off);
  return (code >>> shift) & ((1 << bits) - 1);
};

const checkPalette = (view: DataView, off: number, n: number) => {
  const end = off + n * 8;
  const palette = new DataView(view.buffer, view.byteOffset + off, n * 8);
  for (let i = 0; i < n; i++) {
    const p = off + i * 8;
    if (paletteIndex(palette, i, view.getUint32(p), view.getUint32(p + 4)) !== i)
      invalid('duplicate tuple');
  }
  let next = 0;
  const bits = width(n);
  for (let i = 0; i < VOXEL_RAY_CELL_COUNT; i++) {
    const code = indexAt(view, end, i, bits);
    if (code > next || code >= n) invalid('palette index');
    if (code === next) next++;
  }
  if (next !== n) invalid('unused tuple');
};

// Admit the complete section before allocating any expanded planes.
const validate = (view: DataView, bounds: Bounds, count: number) => {
  let off = HEADER,
    previous = -1;
  for (let i = 0; i < count; i++) {
    if (off + RECORD > view.byteLength) invalid('truncated record');
    previous = orderOf(
      bounds,
      view.getInt32(off, true),
      view.getUint8(off + 4),
      view.getUint8(off + 5),
      previous,
    );
    const n = view.getUint16(off + 6, true);
    off += RECORD;
    if (n > LIMIT || off + sizeOf(n) > view.byteLength) invalid('record length or tag');
    if (n > 1) checkPalette(view, off, n);
    off += sizeOf(n);
  }
  if (off !== view.byteLength) invalid('trailing bytes');
};

const expand = (view: DataView, off: number, n: number, b: VoxelRayBrick) => {
  if (!n) {
    const bytes = new Uint8Array(view.buffer, view.byteOffset + off, 2 * PLANE);
    b.albedoOcc.set(bytes.subarray(0, PLANE));
    b.emissiveRad.set(bytes.subarray(PLANE));
    return;
  }
  const a = words(b.albedoOcc),
    e = words(b.emissiveRad);
  const bits = width(n),
    start = off + n * 8;
  for (let i = 0; i < VOXEL_RAY_CELL_COUNT; i++) {
    const p = off + (bits ? indexAt(view, start, i, bits) * 8 : 0);
    a.setUint32(i * 4, view.getUint32(p));
    e.setUint32(i * 4, view.getUint32(p + 4));
  }
};

export const decodeVoxelRayPayload = (
  bytes: Uint8Array,
  expected?: Partial<Pick<Bounds, 'cx' | 'cz'>>,
): VoxelRayChunkPayload => {
  const view = words(bytes);
  const { bounds, count } = readHeader(view, expected);
  validate(view, bounds, count);
  const bricks: VoxelRayBrick[] = [];
  let off = HEADER;
  for (let i = 0; i < count; i++) {
    const local = bytes[off + 4]!,
      flags = bytes[off + 5]!,
      n = view.getUint16(off + 6, true);
    const bx = bounds.cx * SIDE + (local % SIDE),
      bz = bounds.cz * SIDE + Math.floor(local / SIDE);
    const brick = { ...createVoxelRayBrick(bx, view.getInt32(off, true), bz), flags };
    off += RECORD;
    expand(view, off, n, brick);
    bricks.push(brick);
    off += sizeOf(n);
  }
  return { ...bounds, bricks };
};

/**
 * Canonical engine-agnostic Voxel GI & connected-canopy specification (Track A, #3047).
 * Shared across engine-core, Three.js, Godot 4 and Unity 6 with zero special-case branches.
 */
import {
  VOXEL_GI_ATLAS_COLS,
  VOXEL_GI_BRICK_CORE,
  VOXEL_GI_BRICK_HALO,
  VOXEL_GI_BRICK_STRIDE,
  VOXEL_GI_CELL_COUNT,
  VOXEL_GI_SCHEMA_VERSION,
  VOXEL_GI_SLICE_HEIGHT,
  VOXEL_GI_SLICE_WIDTH,
  voxelGiBrickKey,
} from './constants';

export * from './constants';

export interface VoxelGiChunkMeta {
  readonly schemaVersion: typeof VOXEL_GI_SCHEMA_VERSION;
  readonly cx: number;
  readonly cz: number;
  readonly cellScaleM: number;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
  readonly valid: boolean;
  readonly brickCore: number;
  readonly brickHalo: number;
  readonly staticBounceExcluded: boolean;
}

/** Atlas texel coordinates for a padded brick cell `(px, py, pz)` in slot `slotIndex`. */
export const voxelGiAtlasTexel = (
  slotIndex: number,
  px: number,
  py: number,
  pz: number,
): readonly [number, number] => [
  (slotIndex % VOXEL_GI_ATLAS_COLS) * VOXEL_GI_SLICE_WIDTH + py * VOXEL_GI_BRICK_STRIDE + px,
  Math.floor(slotIndex / VOXEL_GI_ATLAS_COLS) * VOXEL_GI_SLICE_HEIGHT + pz,
];

const SUBVOXEL_KIND_COVERAGE: Readonly<Record<string, number>> = Object.freeze({
  slab: 0.5,
  stair: 0.75,
  wall: 0.375,
  fence: 0.125,
  pane: 0.0625,
  door: 0.1875,
  trapdoor: 0.1875,
  lantern: 0.15,
  carpet: 0.0625,
  vine: 0.08,
  curb: 0.35,
  drain: 0.25,
});

export interface SubVoxelBoxLike {
  readonly from: readonly [number, number, number];
  readonly to: readonly [number, number, number];
}

/** Physical subvoxel occupancy fraction in `[0, 1]` derived from kind and box geometry. */
export const subVoxelCoverage = (
  kind: string,
  boxes?: readonly SubVoxelBoxLike[],
  curbHeightM?: number,
): number => {
  if (kind === 'boxes' && boxes && boxes.length > 0) {
    let volume = 0;
    for (let i = 0; i < boxes.length; i += 1) {
      const box = boxes[i]!;
      volume +=
        Math.max(0, box.to[0] - box.from[0]) *
        Math.max(0, box.to[1] - box.from[1]) *
        Math.max(0, box.to[2] - box.from[2]);
    }
    return Math.min(1, Math.max(0, volume));
  }
  if (kind === 'curb' && curbHeightM !== undefined && Number.isFinite(curbHeightM)) {
    return Math.min(1, Math.max(0, curbHeightM));
  }
  return SUBVOXEL_KIND_COVERAGE[kind] ?? 0;
};

const isFiniteVec3 = (v: readonly [number, number, number]): boolean =>
  Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]);

const validateBounds = (
  prefix: string,
  boundsMin: readonly [number, number, number],
  boundsMax: readonly [number, number, number],
): string | null => {
  if (!isFiniteVec3(boundsMin) || !isFiniteVec3(boundsMax)) {
    return `${prefix} bounds must be finite vec3 values`;
  }
  for (let i = 0; i < 3; i += 1) {
    if (boundsMax[i]! < boundsMin[i]!) return `${prefix} boundsMax[${i}] < boundsMin[${i}]`;
  }
  return null;
};

const isBadScale = (s: number): boolean => !Number.isFinite(s) || s <= 0;

/** Fail-closed validation for chunk GI metadata. */
export const validateVoxelGiChunkMeta = (meta: VoxelGiChunkMeta): string | null => {
  if (meta.schemaVersion !== VOXEL_GI_SCHEMA_VERSION) {
    return `Unsupported voxelGi schemaVersion: ${meta.schemaVersion}`;
  }
  if (!Number.isInteger(meta.cx) || !Number.isInteger(meta.cz)) {
    return 'voxelGi chunk coordinates must be integers';
  }
  if (isBadScale(meta.cellScaleM)) {
    return `voxelGi cellScaleM must be positive finite, got ${meta.cellScaleM}`;
  }
  return (
    validateBounds('voxelGi', meta.boundsMin, meta.boundsMax) ??
    (meta.brickCore !== VOXEL_GI_BRICK_CORE || meta.brickHalo !== VOXEL_GI_BRICK_HALO
      ? 'voxelGi brick dimensions mismatch canonical spec'
      : null)
  );
};

/** Canonical `AGIB` v1 binary chunk payload constants (shared across Three, Godot, Unity). */
export const VOXEL_GI_PAYLOAD_MAGIC = Object.freeze([65, 71, 73, 66] as const);
export const VOXEL_GI_PAYLOAD_VERSION = 1;
export const VOXEL_GI_PAYLOAD_HEADER_BYTES = 28;
export const VOXEL_GI_PAYLOAD_BRICK_HEADER_BYTES = 48;
/** Layout 1: contiguous f32le opacity[1], transmittance[1], skyVisibility[1], albedo[3], shR/G/B[4]. */
export const VOXEL_GI_PAYLOAD_CHANNEL_LAYOUT = 1;
export const VOXEL_GI_PAYLOAD_FLOATS_PER_CELL = 18;
export const VOXEL_GI_PAYLOAD_BRICK_BYTES =
  VOXEL_GI_PAYLOAD_BRICK_HEADER_BYTES + VOXEL_GI_CELL_COUNT * VOXEL_GI_PAYLOAD_FLOATS_PER_CELL * 4;

export interface VoxelGiPayloadBrick {
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly cellScaleM: number;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
  readonly valid: boolean;
  readonly staticBounceExcluded: boolean;
  readonly opacity: Float32Array;
  readonly transmittance: Float32Array;
  readonly skyVisibility: Float32Array;
  readonly albedo: Float32Array;
  readonly shR: Float32Array;
  readonly shG: Float32Array;
  readonly shB: Float32Array;
}

type PayloadChannelKey =
  'opacity' | 'transmittance' | 'skyVisibility' | 'albedo' | 'shR' | 'shG' | 'shB';

const PAYLOAD_CHANNELS: readonly (readonly [PayloadChannelKey, number])[] = Object.freeze([
  ['opacity', VOXEL_GI_CELL_COUNT],
  ['transmittance', VOXEL_GI_CELL_COUNT],
  ['skyVisibility', VOXEL_GI_CELL_COUNT],
  ['albedo', VOXEL_GI_CELL_COUNT * 3],
  ['shR', VOXEL_GI_CELL_COUNT * 4],
  ['shG', VOXEL_GI_CELL_COUNT * 4],
  ['shB', VOXEL_GI_CELL_COUNT * 4],
]);

const isFiniteArray = (arr: Float32Array): boolean => {
  for (let i = 0; i < arr.length; i += 1) {
    if (!Number.isFinite(arr[i]!)) return false;
  }
  return true;
};

const validatePayloadBrick = (brick: VoxelGiPayloadBrick): string | null => {
  if (!Number.isInteger(brick.cx) || !Number.isInteger(brick.cy) || !Number.isInteger(brick.cz)) {
    return 'brick coordinates must be integers';
  }
  if (isBadScale(brick.cellScaleM)) return 'brick cellScaleM must be positive finite';
  const bErr = validateBounds('brick', brick.boundsMin, brick.boundsMax);
  if (bErr) return bErr;
  if (!brick.valid) return 'brick marked invalid';
  for (const [name, len] of PAYLOAD_CHANNELS) {
    const arr = brick[name];
    if (arr.length !== len) return `invalid ${name} length: ${arr.length}, expected ${len}`;
    if (!isFiniteArray(arr)) return `non-finite value in ${name}`;
  }
  return null;
};

const writeF32Channel = (view: DataView, off: number, arr: Float32Array): number => {
  for (let i = 0; i < arr.length; i += 1) view.setFloat32(off + i * 4, arr[i]!, true);
  return off + arr.length * 4;
};

const readF32Channel = (view: DataView, off: number, len: number, label: string): Float32Array => {
  const out = new Float32Array(len);
  for (let i = 0; i < len; i += 1) {
    const v = view.getFloat32(off + i * 4, true);
    if (!Number.isFinite(v)) throw new Error(`Voxel GI payload: non-finite ${label}[${i}]`);
    out[i] = v;
  }
  return out;
};

const readVec3 = (view: DataView, off: number): [number, number, number] => [
  view.getFloat32(off, true),
  view.getFloat32(off + 4, true),
  view.getFloat32(off + 8, true),
];

const checkHeader = (
  view: DataView,
  bytes: Uint8Array,
  expected?: { readonly cx?: number; readonly cz?: number },
): number => {
  if (bytes.byteLength < VOXEL_GI_PAYLOAD_HEADER_BYTES) {
    throw new Error('Voxel GI payload: missing or truncated header');
  }
  for (let i = 0; i < VOXEL_GI_PAYLOAD_MAGIC.length; i += 1) {
    if (bytes[i] !== VOXEL_GI_PAYLOAD_MAGIC[i]) throw new Error('Voxel GI payload: invalid magic');
  }
  if (view.getUint16(4, true) !== VOXEL_GI_PAYLOAD_VERSION) {
    throw new Error('Voxel GI payload: unsupported version');
  }
  if (
    view.getUint16(6, true) !== VOXEL_GI_BRICK_CORE ||
    view.getUint16(8, true) !== VOXEL_GI_BRICK_HALO ||
    view.getUint16(10, true) !== VOXEL_GI_BRICK_STRIDE
  ) {
    throw new Error('Voxel GI payload: brick dimensions mismatch');
  }
  if (view.getUint16(12, true) !== VOXEL_GI_PAYLOAD_CHANNEL_LAYOUT) {
    throw new Error('Voxel GI payload: unsupported channel layout');
  }
  if (view.getUint16(14, true) !== 0) throw new Error('Voxel GI payload: unsupported flags');
  const [chunkCx, chunkCz, brickCount] = [
    view.getInt32(16, true),
    view.getInt32(20, true),
    view.getUint32(24, true),
  ];
  if (expected?.cx !== undefined && chunkCx !== expected.cx) {
    throw new Error(`Voxel GI payload: chunk cx mismatch (${chunkCx} != ${expected.cx})`);
  }
  if (expected?.cz !== undefined && chunkCz !== expected.cz) {
    throw new Error(`Voxel GI payload: chunk cz mismatch (${chunkCz} != ${expected.cz})`);
  }
  if (brickCount === 0) throw new Error('Voxel GI payload: empty brick count');
  const expectedBytes = VOXEL_GI_PAYLOAD_HEADER_BYTES + brickCount * VOXEL_GI_PAYLOAD_BRICK_BYTES;
  if (!Number.isSafeInteger(expectedBytes) || bytes.byteLength !== expectedBytes) {
    throw new Error(`Voxel GI payload: byte length ${bytes.byteLength}, expected ${expectedBytes}`);
  }
  return brickCount;
};

const assertPayloadHeader = (
  bytes: Uint8Array | undefined,
  expected?: { readonly cx?: number; readonly cz?: number },
): { readonly view: DataView; readonly brickCount: number } => {
  if (!bytes || bytes.byteLength < VOXEL_GI_PAYLOAD_HEADER_BYTES) {
    throw new Error('Voxel GI payload: missing or truncated header');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { view, brickCount: checkHeader(view, bytes, expected) };
};

/** Encodes one chunk's vertical GI bricks into a canonical little-endian `AGIB` v1 payload. */
export const encodeVoxelGiPayload = (
  chunkCx: number,
  chunkCz: number,
  bricks: readonly VoxelGiPayloadBrick[],
): Uint8Array => {
  if (!Number.isInteger(chunkCx) || !Number.isInteger(chunkCz)) {
    throw new RangeError('Voxel GI payload chunk coordinates must be integers');
  }
  if (bricks.length === 0) throw new RangeError('Voxel GI payload requires at least one brick');
  const seen = new Set<string>();
  const bytes = new Uint8Array(
    VOXEL_GI_PAYLOAD_HEADER_BYTES + bricks.length * VOXEL_GI_PAYLOAD_BRICK_BYTES,
  );
  const view = new DataView(bytes.buffer);
  bytes.set(VOXEL_GI_PAYLOAD_MAGIC, 0);
  view.setUint16(4, VOXEL_GI_PAYLOAD_VERSION, true);
  view.setUint16(6, VOXEL_GI_BRICK_CORE, true);
  view.setUint16(8, VOXEL_GI_BRICK_HALO, true);
  view.setUint16(10, VOXEL_GI_BRICK_STRIDE, true);
  view.setUint16(12, VOXEL_GI_PAYLOAD_CHANNEL_LAYOUT, true);
  view.setUint16(14, 0, true);
  view.setInt32(16, chunkCx, true);
  view.setInt32(20, chunkCz, true);
  view.setUint32(24, bricks.length, true);
  let off = VOXEL_GI_PAYLOAD_HEADER_BYTES;
  for (let i = 0; i < bricks.length; i += 1) {
    const b = bricks[i]!;
    const err = validatePayloadBrick(b);
    if (err !== null) throw new Error(`Voxel GI payload brick[${i}]: ${err}`);
    const key = voxelGiBrickKey(b.cx, b.cy, b.cz);
    if (seen.has(key)) throw new Error(`Voxel GI payload duplicate brick coordinate ${key}`);
    seen.add(key);
    view.setInt32(off, b.cx, true);
    view.setInt32(off + 4, b.cy, true);
    view.setInt32(off + 8, b.cz, true);
    view.setFloat32(off + 12, b.cellScaleM, true);
    for (let a = 0; a < 3; a += 1) {
      view.setFloat32(off + 16 + a * 4, b.boundsMin[a]!, true);
      view.setFloat32(off + 28 + a * 4, b.boundsMax[a]!, true);
    }
    view.setUint8(off + 40, 1);
    view.setUint8(off + 41, b.staticBounceExcluded ? 1 : 0);
    view.setUint16(off + 42, 0, true);
    view.setUint32(off + 44, VOXEL_GI_CELL_COUNT, true);
    off += VOXEL_GI_PAYLOAD_BRICK_HEADER_BYTES;
    for (const [name] of PAYLOAD_CHANNELS) off = writeF32Channel(view, off, b[name]);
  }
  return bytes;
};

/** Decodes and strictly validates a canonical `AGIB` v1 chunk GI payload (fail-closed). */
export const decodeVoxelGiPayload = (
  bytes: Uint8Array | undefined,
  expected?: { readonly cx?: number; readonly cz?: number },
): readonly VoxelGiPayloadBrick[] => {
  const { view, brickCount } = assertPayloadHeader(bytes, expected);
  const seen = new Set<string>();
  const out: VoxelGiPayloadBrick[] = [];
  let off = VOXEL_GI_PAYLOAD_HEADER_BYTES;
  for (let i = 0; i < brickCount; i += 1) {
    const cx = view.getInt32(off, true);
    const cy = view.getInt32(off + 4, true);
    const cz = view.getInt32(off + 8, true);
    const key = voxelGiBrickKey(cx, cy, cz);
    if (seen.has(key)) throw new Error(`Voxel GI payload: duplicate brick coordinate ${key}`);
    seen.add(key);
    const cellScaleM = view.getFloat32(off + 12, true);
    const boundsMin = readVec3(view, off + 16);
    const boundsMax = readVec3(view, off + 28);
    const validByte = view.getUint8(off + 40);
    const staticBounceByte = view.getUint8(off + 41);
    const reserved = view.getUint16(off + 42, true);
    const cellCount = view.getUint32(off + 44, true);
    if (isBadScale(cellScaleM)) throw new Error(`Voxel GI payload brick[${i}]: invalid cellScaleM`);
    const bErr = validateBounds(`Voxel GI payload brick[${i}]:`, boundsMin, boundsMax);
    if (bErr) throw new Error(bErr);
    if (validByte !== 1) throw new Error(`Voxel GI payload brick[${i}]: invalid flag ${validByte}`);
    if (staticBounceByte > 1 || reserved !== 0) {
      throw new Error(`Voxel GI payload brick[${i}]: invalid brick flags`);
    }
    if (cellCount !== VOXEL_GI_CELL_COUNT) {
      throw new Error(`Voxel GI payload brick[${i}]: cellCount ${cellCount} mismatch`);
    }
    off += VOXEL_GI_PAYLOAD_BRICK_HEADER_BYTES;
    const channels = {} as Record<PayloadChannelKey, Float32Array>;
    for (const [name, len] of PAYLOAD_CHANNELS) {
      channels[name] = readF32Channel(view, off, len, name);
      off += len * 4;
    }
    out.push({
      cx,
      cy,
      cz,
      cellScaleM,
      boundsMin,
      boundsMax,
      valid: true,
      staticBounceExcluded: staticBounceByte === 1,
      ...channels,
    });
  }
  return out;
};

export * from './lpvSolver';
export * from './foliage';

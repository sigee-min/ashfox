/**
 * Canonical engine-agnostic Voxel GI & connected-canopy specification (Track A, #3047).
 * Shared across engine-core, Three.js, Godot 4 and Unity 6 with zero special-case branches.
 */

export const VOXEL_GI_SCHEMA_VERSION = 1;

export type VoxelGiTier = 'balanced' | 'high' | 'ultra';

export interface VoxelGiTierConfig {
  readonly enabled: boolean;
  readonly propagationIterations: number;
  readonly dirtyBricksPerFrame: number;
  readonly maxBricks: number;
  readonly atlasCols: number;
  readonly atlasRows: number;
}

export const VOXEL_GI_BRICK_CORE = 8;
export const VOXEL_GI_BRICK_HALO = 1;
export const VOXEL_GI_BRICK_STRIDE = VOXEL_GI_BRICK_CORE + VOXEL_GI_BRICK_HALO * 2;
export const VOXEL_GI_CELL_COUNT =
  VOXEL_GI_BRICK_STRIDE * VOXEL_GI_BRICK_STRIDE * VOXEL_GI_BRICK_STRIDE;

/**
 * 2D tiled slice atlas dimensions for WebGL2 renderable RGBA16F (and native RGBAH / ARGBHalf).
 * Each brick occupies `100 x 10` texels (10 Y-slices stacked horizontally by X); 8x8 bricks fit
 * in `800 x 80` = 64,000 texels (~0.5 MiB per RGBA16F slice). Zero texImage3D needed.
 */
export const VOXEL_GI_SLICE_WIDTH = VOXEL_GI_BRICK_STRIDE * VOXEL_GI_BRICK_STRIDE;
export const VOXEL_GI_SLICE_HEIGHT = VOXEL_GI_BRICK_STRIDE;
export const VOXEL_GI_ATLAS_COLS = 8;
export const VOXEL_GI_ATLAS_ROWS = 8;
export const VOXEL_GI_ATLAS_WIDTH = VOXEL_GI_ATLAS_COLS * VOXEL_GI_SLICE_WIDTH;
export const VOXEL_GI_ATLAS_HEIGHT = VOXEL_GI_ATLAS_ROWS * VOXEL_GI_SLICE_HEIGHT;

export const VOXEL_GI_TIERS: Readonly<Record<VoxelGiTier, VoxelGiTierConfig>> = Object.freeze({
  balanced: Object.freeze({
    enabled: true,
    propagationIterations: 2,
    dirtyBricksPerFrame: 4,
    maxBricks: 64,
    atlasCols: VOXEL_GI_ATLAS_COLS,
    atlasRows: VOXEL_GI_ATLAS_ROWS,
  }),
  high: Object.freeze({
    enabled: true,
    propagationIterations: 3,
    dirtyBricksPerFrame: 8,
    maxBricks: 64,
    atlasCols: VOXEL_GI_ATLAS_COLS,
    atlasRows: VOXEL_GI_ATLAS_ROWS,
  }),
  ultra: Object.freeze({
    enabled: true,
    propagationIterations: 4,
    dirtyBricksPerFrame: 16,
    maxBricks: 64,
    atlasCols: VOXEL_GI_ATLAS_COLS,
    atlasRows: VOXEL_GI_ATLAS_ROWS,
  }),
});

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

export interface VoxelGiSample {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly skyVisibility: number;
  readonly valid: boolean;
}

export const VOXEL_GI_NEUTRAL_SAMPLE: VoxelGiSample = Object.freeze({
  r: 0,
  g: 0,
  b: 0,
  skyVisibility: 1,
  valid: false,
});

/** Canonical brick key safe for negative integer chunk coordinates (no sign collisions). */
export const voxelGiBrickKey = (cx: number, cy: number, cz: number): string =>
  `${Math.trunc(cx)}:${Math.trunc(cy)}:${Math.trunc(cz)}`;

/** Euclidean cell index inside a padded `10 x 10 x 10` brick (`px, py, pz` in `[0, 9]`). */
export const voxelGiCellIndex = (px: number, py: number, pz: number): number =>
  (pz * VOXEL_GI_BRICK_STRIDE + px) * VOXEL_GI_BRICK_STRIDE + py;

/** Atlas texel coordinates for a padded brick cell `(px, py, pz)` in slot `slotIndex`. */
export const voxelGiAtlasTexel = (
  slotIndex: number,
  px: number,
  py: number,
  pz: number,
): readonly [number, number] => {
  const col = slotIndex % VOXEL_GI_ATLAS_COLS;
  const row = Math.floor(slotIndex / VOXEL_GI_ATLAS_COLS);
  const tx = col * VOXEL_GI_SLICE_WIDTH + py * VOXEL_GI_BRICK_STRIDE + px;
  const ty = row * VOXEL_GI_SLICE_HEIGHT + pz;
  return [tx, ty];
};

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

/**
 * Physical subvoxel occupancy fraction in `[0, 1]` derived from subvoxel kind and actual
 * box geometry when present (used for opacity and sky visibility inside GI bricks).
 */
export const subVoxelCoverage = (
  kind: string,
  boxes?: readonly SubVoxelBoxLike[],
  curbHeightM?: number,
): number => {
  if (kind === 'boxes' && boxes && boxes.length > 0) {
    let volume = 0;
    for (let i = 0; i < boxes.length; i += 1) {
      const box = boxes[i]!;
      const dx = Math.max(0, box.to[0] - box.from[0]);
      const dy = Math.max(0, box.to[1] - box.from[1]);
      const dz = Math.max(0, box.to[2] - box.from[2]);
      volume += dx * dy * dz;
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

/** Fail-closed validation for chunk GI metadata. */
export const validateVoxelGiChunkMeta = (meta: VoxelGiChunkMeta): string | null => {
  if (meta.schemaVersion !== VOXEL_GI_SCHEMA_VERSION) {
    return `Unsupported voxelGi schemaVersion: ${meta.schemaVersion}`;
  }
  if (!Number.isInteger(meta.cx) || !Number.isInteger(meta.cz)) {
    return 'voxelGi chunk coordinates must be integers';
  }
  if (!Number.isFinite(meta.cellScaleM) || meta.cellScaleM <= 0) {
    return `voxelGi cellScaleM must be positive finite, got ${meta.cellScaleM}`;
  }
  if (!isFiniteVec3(meta.boundsMin) || !isFiniteVec3(meta.boundsMax)) {
    return 'voxelGi bounds must be finite vec3 values';
  }
  for (let i = 0; i < 3; i += 1) {
    if (meta.boundsMax[i]! < meta.boundsMin[i]!) {
      return `voxelGi boundsMax[${i}] < boundsMin[${i}]`;
    }
  }
  if (meta.brickCore !== VOXEL_GI_BRICK_CORE || meta.brickHalo !== VOXEL_GI_BRICK_HALO) {
    return 'voxelGi brick dimensions mismatch canonical spec';
  }
  return null;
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
  if (!Number.isFinite(brick.cellScaleM) || brick.cellScaleM <= 0) {
    return 'brick cellScaleM must be positive finite';
  }
  if (!isFiniteVec3(brick.boundsMin) || !isFiniteVec3(brick.boundsMax)) {
    return 'brick bounds must be finite vec3 values';
  }
  for (let i = 0; i < 3; i += 1) {
    if (brick.boundsMax[i]! < brick.boundsMin[i]!) {
      return `brick boundsMax[${i}] < boundsMin[${i}]`;
    }
  }
  if (!brick.valid) return 'brick marked invalid';
  const expected: readonly (readonly [string, Float32Array, number])[] = [
    ['opacity', brick.opacity, VOXEL_GI_CELL_COUNT],
    ['transmittance', brick.transmittance, VOXEL_GI_CELL_COUNT],
    ['skyVisibility', brick.skyVisibility, VOXEL_GI_CELL_COUNT],
    ['albedo', brick.albedo, VOXEL_GI_CELL_COUNT * 3],
    ['shR', brick.shR, VOXEL_GI_CELL_COUNT * 4],
    ['shG', brick.shG, VOXEL_GI_CELL_COUNT * 4],
    ['shB', brick.shB, VOXEL_GI_CELL_COUNT * 4],
  ];
  for (const [name, arr, len] of expected) {
    if (arr.length !== len) return `invalid ${name} length: ${arr.length}, expected ${len}`;
    if (!isFiniteArray(arr)) return `non-finite value in ${name}`;
  }
  return null;
};

const writeF32Channel = (view: DataView, off: number, arr: Float32Array): number => {
  for (let i = 0; i < arr.length; i += 1) {
    view.setFloat32(off + i * 4, arr[i]!, true);
  }
  return off + arr.length * 4;
};

const readF32Channel = (view: DataView, off: number, len: number, label: string): Float32Array => {
  const out = new Float32Array(len);
  for (let i = 0; i < len; i += 1) {
    const v = view.getFloat32(off + i * 4, true);
    if (!Number.isFinite(v)) {
      throw new Error(`Voxel GI payload: non-finite ${label}[${i}]`);
    }
    out[i] = v;
  }
  return out;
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
  if (bricks.length === 0) {
    throw new RangeError('Voxel GI payload requires at least one brick');
  }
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
    view.setFloat32(off + 16, b.boundsMin[0], true);
    view.setFloat32(off + 20, b.boundsMin[1], true);
    view.setFloat32(off + 24, b.boundsMin[2], true);
    view.setFloat32(off + 28, b.boundsMax[0], true);
    view.setFloat32(off + 32, b.boundsMax[1], true);
    view.setFloat32(off + 36, b.boundsMax[2], true);
    view.setUint8(off + 40, 1);
    view.setUint8(off + 41, b.staticBounceExcluded ? 1 : 0);
    view.setUint16(off + 42, 0, true);
    view.setUint32(off + 44, VOXEL_GI_CELL_COUNT, true);
    off += VOXEL_GI_PAYLOAD_BRICK_HEADER_BYTES;
    off = writeF32Channel(view, off, b.opacity);
    off = writeF32Channel(view, off, b.transmittance);
    off = writeF32Channel(view, off, b.skyVisibility);
    off = writeF32Channel(view, off, b.albedo);
    off = writeF32Channel(view, off, b.shR);
    off = writeF32Channel(view, off, b.shG);
    off = writeF32Channel(view, off, b.shB);
  }
  return bytes;
};

/** Decodes and strictly validates a canonical `AGIB` v1 chunk GI payload (fail-closed). */
export const decodeVoxelGiPayload = (
  bytes: Uint8Array | undefined,
  expected?: { readonly cx?: number; readonly cz?: number },
): readonly VoxelGiPayloadBrick[] => {
  if (!bytes || bytes.byteLength < VOXEL_GI_PAYLOAD_HEADER_BYTES) {
    throw new Error('Voxel GI payload: missing or truncated header');
  }
  for (let i = 0; i < VOXEL_GI_PAYLOAD_MAGIC.length; i += 1) {
    if (bytes[i] !== VOXEL_GI_PAYLOAD_MAGIC[i]) {
      throw new Error('Voxel GI payload: invalid magic');
    }
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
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
  if (view.getUint16(14, true) !== 0) {
    throw new Error('Voxel GI payload: unsupported flags');
  }
  const chunkCx = view.getInt32(16, true);
  const chunkCz = view.getInt32(20, true);
  if (expected?.cx !== undefined && chunkCx !== expected.cx) {
    throw new Error(`Voxel GI payload: chunk cx mismatch (${chunkCx} != ${expected.cx})`);
  }
  if (expected?.cz !== undefined && chunkCz !== expected.cz) {
    throw new Error(`Voxel GI payload: chunk cz mismatch (${chunkCz} != ${expected.cz})`);
  }
  const brickCount = view.getUint32(24, true);
  if (brickCount === 0) {
    throw new Error('Voxel GI payload: empty brick count');
  }
  const expectedBytes = VOXEL_GI_PAYLOAD_HEADER_BYTES + brickCount * VOXEL_GI_PAYLOAD_BRICK_BYTES;
  if (!Number.isSafeInteger(expectedBytes) || bytes.byteLength !== expectedBytes) {
    throw new Error(`Voxel GI payload: byte length ${bytes.byteLength}, expected ${expectedBytes}`);
  }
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
    const boundsMin: [number, number, number] = [
      view.getFloat32(off + 16, true),
      view.getFloat32(off + 20, true),
      view.getFloat32(off + 24, true),
    ];
    const boundsMax: [number, number, number] = [
      view.getFloat32(off + 28, true),
      view.getFloat32(off + 32, true),
      view.getFloat32(off + 36, true),
    ];
    const validByte = view.getUint8(off + 40);
    const staticBounceByte = view.getUint8(off + 41);
    const reserved = view.getUint16(off + 42, true);
    const cellCount = view.getUint32(off + 44, true);
    if (!Number.isFinite(cellScaleM) || cellScaleM <= 0) {
      throw new Error(`Voxel GI payload brick[${i}]: invalid cellScaleM`);
    }
    if (!isFiniteVec3(boundsMin) || !isFiniteVec3(boundsMax)) {
      throw new Error(`Voxel GI payload brick[${i}]: non-finite bounds`);
    }
    for (let a = 0; a < 3; a += 1) {
      if (boundsMax[a]! < boundsMin[a]!) {
        throw new Error(`Voxel GI payload brick[${i}]: boundsMax[${a}] < boundsMin[${a}]`);
      }
    }
    if (validByte !== 1) throw new Error(`Voxel GI payload brick[${i}]: invalid flag ${validByte}`);
    if (staticBounceByte > 1 || reserved !== 0) {
      throw new Error(`Voxel GI payload brick[${i}]: invalid brick flags`);
    }
    if (cellCount !== VOXEL_GI_CELL_COUNT) {
      throw new Error(`Voxel GI payload brick[${i}]: cellCount ${cellCount} mismatch`);
    }
    off += VOXEL_GI_PAYLOAD_BRICK_HEADER_BYTES;
    const opacity = readF32Channel(view, off, VOXEL_GI_CELL_COUNT, 'opacity');
    off += VOXEL_GI_CELL_COUNT * 4;
    const transmittance = readF32Channel(view, off, VOXEL_GI_CELL_COUNT, 'transmittance');
    off += VOXEL_GI_CELL_COUNT * 4;
    const skyVisibility = readF32Channel(view, off, VOXEL_GI_CELL_COUNT, 'skyVisibility');
    off += VOXEL_GI_CELL_COUNT * 4;
    const albedo = readF32Channel(view, off, VOXEL_GI_CELL_COUNT * 3, 'albedo');
    off += VOXEL_GI_CELL_COUNT * 12;
    const shR = readF32Channel(view, off, VOXEL_GI_CELL_COUNT * 4, 'shR');
    off += VOXEL_GI_CELL_COUNT * 16;
    const shG = readF32Channel(view, off, VOXEL_GI_CELL_COUNT * 4, 'shG');
    off += VOXEL_GI_CELL_COUNT * 16;
    const shB = readF32Channel(view, off, VOXEL_GI_CELL_COUNT * 4, 'shB');
    off += VOXEL_GI_CELL_COUNT * 16;
    out.push({
      cx,
      cy,
      cz,
      cellScaleM,
      boundsMin,
      boundsMax,
      valid: true,
      staticBounceExcluded: staticBounceByte === 1,
      opacity,
      transmittance,
      skyVisibility,
      albedo,
      shR,
      shG,
      shB,
    });
  }
  return out;
};

export * from './lpvSolver';
export * from './foliage';

/**
 * Canonical PCG coordinate, tile address, artifact and digest primitives (Layer 1 spec SSOT).
 *
 * Right-handed Y-up metres, floor division for negative coordinates, half-open
 * `[min, max)` cell ownership, row-major `(z, x)` order, and JS/Rust-safe integers
 * (`i32` coords, `u32` lengths/counts/seeds/variants, lowercase SHA-256 hex digests).
 * Reuses existing binary layouts from `worldManifest.ts` and `worldWire.ts`.
 */

import { wireRecordError, wireRequired, type WireTable } from './wire.ts';
import { WORLD_HEIGHT_BIN_LAYOUT, worldChunkFile } from './worldManifest.ts';
import { ASUB_WIRE } from './worldWire.ts';

export const PCG_SCHEMA_VERSION = 1;
export const PCG_COORDINATE_SYSTEM = 'y_up_metres_rh';
export const PCG_OWNERSHIP_RULE = 'half_open_floor_neg';
export const PCG_HLOD_SPANS_M = Object.freeze([64, 256, 1024, 4096] as const);
export const PCG_HLOD_MAX_LEVEL = 5;
export const PCG_I32_MIN = -2147483648;
export const PCG_I32_MAX = 2147483647;
export const PCG_U32_MAX = 4294967295;
export const PCG_CODECS = Object.freeze(['raw', 'meshopt', 'zstd', 'gzip'] as const);
export type PcgCodec = (typeof PCG_CODECS)[number];

export const PCG_ARTIFACT_LAYOUTS = Object.freeze({
  mesh: 'gltf_glb_v2',
  height: WORLD_HEIGHT_BIN_LAYOUT,
  nav: 'nav_bitmask_u8',
  sub: `asub_v${ASUB_WIRE.version}`,
  gi: 'agib_v1',
  ray: 'aray_v1',
  placements: 'pcg_placements_json_v1',
  meta: 'pcg_tile_meta_json_v1',
} as const);

export type PcgArtifactKind = keyof typeof PCG_ARTIFACT_LAYOUTS;
const PCG_ARTIFACT_KINDS = Object.freeze(Object.keys(PCG_ARTIFACT_LAYOUTS) as PcgArtifactKind[]);
const PCG_CHUNK_REQUIRED_KINDS: readonly PcgArtifactKind[] = Object.freeze([
  'mesh',
  'height',
  'nav',
]);
const PCG_ARTIFACT_DEPS: ReadonlyArray<readonly [PcgArtifactKind, PcgArtifactKind]> = Object.freeze(
  [
    ['height', 'nav'],
    ['nav', 'height'],
    ['gi', 'ray'],
    ['ray', 'gi'],
    ['sub', 'height'],
  ],
);

const PCG_HLOD_EXT: Readonly<Record<PcgArtifactKind, string>> = Object.freeze({
  mesh: 'glb',
  height: 'height.bin',
  nav: 'nav.bin',
  sub: 'sub.bin',
  gi: 'gi.bin',
  ray: 'ray.bin',
  placements: 'placements.json',
  meta: 'meta.json',
});

export type PcgCoord2 = readonly [number, number];
export type PcgVec3 = readonly [number, number, number];
export type PcgQuat = readonly [number, number, number, number];

export interface PcgBoundsXz {
  readonly minX: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxZ: number;
}

export interface PcgBounds3 {
  readonly min: PcgVec3;
  readonly max: PcgVec3;
}

export interface PcgTileAddress {
  readonly level: number;
  readonly tx: number;
  readonly tz: number;
}

export interface PcgArtifactRef {
  readonly kind: PcgArtifactKind;
  readonly path: string;
  readonly layout: (typeof PCG_ARTIFACT_LAYOUTS)[PcgArtifactKind];
  readonly codec: PcgCodec;
  readonly byteLength: number;
  readonly digest: string;
  readonly boundsMin: PcgVec3;
  readonly boundsMax: PcgVec3;
}

export const PCG_BOUNDS3_WIRE = {
  min: wireRequired('vec3'),
  max: wireRequired('vec3'),
} as const satisfies WireTable;

export const PCG_ARTIFACT_WIRE = {
  kind: wireRequired('enum', PCG_ARTIFACT_KINDS),
  path: wireRequired('text'),
  layout: wireRequired('text'),
  codec: wireRequired('enum', PCG_CODECS),
  byteLength: wireRequired('count'),
  digest: wireRequired('text'),
  boundsMin: wireRequired('vec3'),
  boundsMax: wireRequired('vec3'),
} as const satisfies WireTable;

export const PCG_TILE_ADDR_WIRE = {
  level: wireRequired('index'),
  tx: wireRequired('finite'),
  tz: wireRequired('finite'),
} as const satisfies WireTable;

const PCG_DIGEST_RE = /^[0-9a-f]{64}$/;
const PCG_PATH_SEG_RE = /^[A-Za-z0-9._-]+$/;
const PCG_EPS = 1e-6;
const UTF8_ENCODER = new TextEncoder();

export function failPcg(message: string): never {
  throw new Error(`PCG index: ${message}`);
}

export const pcgNormZero = (n: number): number => (n === 0 ? 0 : n);

export const checkPcgRecord = (
  value: unknown,
  wire: WireTable,
  label: string,
): Readonly<Record<string, unknown>> => {
  const err = wireRecordError(value, wire, label, true);
  if (err !== null) failPcg(err);
  return value as Readonly<Record<string, unknown>>;
};

export const isPcgI32 = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value >= PCG_I32_MIN &&
  value <= PCG_I32_MAX;

export const isPcgU32 = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= PCG_U32_MAX;

export const isPcgHexDigest = (value: unknown): value is string =>
  typeof value === 'string' && PCG_DIGEST_RE.test(value);

export const assertPcgI32 = (value: unknown, label: string): number =>
  isPcgI32(value) ? pcgNormZero(value) : failPcg(`${label} must be an i32 integer`);

export const assertPcgU32 = (value: unknown, label: string): number =>
  isPcgU32(value) ? pcgNormZero(value) : failPcg(`${label} must be a u32 integer`);

export const assertPcgDigest = (value: unknown, label: string): string =>
  isPcgHexDigest(value) ? value : failPcg(`${label} must be a 64-char lowercase hex digest`);

export function assertPcgCoord2(value: unknown, label: string): PcgCoord2 {
  if (!Array.isArray(value) || value.length !== 2) failPcg(`${label} must be an [x, z] pair`);
  return [assertPcgI32(value[0], `${label}[0]`), assertPcgI32(value[1], `${label}[1]`)];
}

export function assertPcgSafePath(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256)
    failPcg(`${label} must be a bounded non-empty relative path`);
  if (value.startsWith('/') || value.endsWith('/') || value.includes('\\'))
    failPcg(`${label} contains an invalid path separator`);
  const parts = value.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || !PCG_PATH_SEG_RE.test(part))
      failPcg(`${label} contains an invalid path segment '${part}'`);
  }
  return value;
}

/** Exact integer floor division preserving negative cell ownership (`floor(-1/16) === -1`). */
export const pcgFloorDiv = (n: number, d: number): number => {
  if (!isPcgI32(n) || !isPcgI32(d) || d <= 0)
    failPcg(`pcgFloorDiv expects i32 numerator and positive i32 divisor`);
  return pcgNormZero(Math.floor(n / d));
};

export const pcgWorldToCell = (x: number, z: number, cellSizeM: number): PcgCoord2 => {
  if (!Number.isFinite(x) || !Number.isFinite(z) || !Number.isFinite(cellSizeM) || cellSizeM <= 0)
    failPcg('pcgWorldToCell requires finite coordinates and positive cell size');
  return [
    assertPcgI32(Math.floor(x / cellSizeM), 'cell.x'),
    assertPcgI32(Math.floor(z / cellSizeM), 'cell.z'),
  ];
};

export const pcgCellToPage = (cx: number, cz: number, cellsPerPageAxis: number): PcgCoord2 => [
  pcgFloorDiv(cx, cellsPerPageAxis),
  pcgFloorDiv(cz, cellsPerPageAxis),
];

export const pcgCellBounds = (cx: number, cz: number, sizeM: number): PcgBoundsXz => ({
  minX: pcgNormZero(cx * sizeM),
  minZ: pcgNormZero(cz * sizeM),
  maxX: pcgNormZero((cx + 1) * sizeM),
  maxZ: pcgNormZero((cz + 1) * sizeM),
});

export const pcgHlodSpanForLevel = (level: number): number | undefined => {
  if (!isPcgU32(level) || level > PCG_HLOD_MAX_LEVEL) return undefined;
  return level <= 2 ? PCG_HLOD_SPANS_M[0] : PCG_HLOD_SPANS_M[level - 2];
};

export function pcgTileBounds(addr: PcgTileAddress, minY: number, maxY: number): PcgBounds3 {
  const span = pcgHlodSpanForLevel(addr.level);
  if (span === undefined) failPcg(`unsupported tile level ${addr.level}`);
  const b = pcgCellBounds(addr.tx, addr.tz, span);
  return { min: [b.minX, minY, b.minZ], max: [b.maxX, maxY, b.maxZ] };
}

export const pcgPointInBoundsXz = (x: number, z: number, b: PcgBoundsXz): boolean =>
  x >= b.minX && x < b.maxX && z >= b.minZ && z < b.maxZ;

export const pcgBoundsXzOverlaps = (a: PcgBoundsXz, b: PcgBoundsXz): boolean =>
  a.minX < b.maxX && a.maxX > b.minX && a.minZ < b.maxZ && a.maxZ > b.minZ;

export const pcgCompareCoord = (a: PcgCoord2, b: PcgCoord2): number => a[1] - b[1] || a[0] - b[0];

export const pcgCompareTileAddr = (a: PcgTileAddress, b: PcgTileAddress): number =>
  a.level - b.level || a.tz - b.tz || a.tx - b.tx;

export const pcgCellKey = (cx: number, cz: number): string =>
  `${pcgNormZero(cx)},${pcgNormZero(cz)}`;

export const pcgTileKey = (addr: PcgTileAddress): string =>
  `${addr.level}:${pcgNormZero(addr.tx)},${pcgNormZero(addr.tz)}`;

const isFiniteVec3 = (v: unknown): v is PcgVec3 =>
  Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n));

export function pcgValidateBounds3(min: unknown, max: unknown, label: string): PcgBounds3 {
  if (!isFiniteVec3(min) || !isFiniteVec3(max))
    failPcg(`${label} must have finite vec3 min and max`);
  for (let i = 0; i < 3; i += 1) {
    if (max[i]! < min[i]!) failPcg(`${label} max[${i}] is below min[${i}]`);
  }
  return {
    min: [pcgNormZero(min[0]), pcgNormZero(min[1]), pcgNormZero(min[2])],
    max: [pcgNormZero(max[0]), pcgNormZero(max[1]), pcgNormZero(max[2])],
  };
}

export const pcgContainsBounds3 = (
  outer: PcgBounds3,
  inner: PcgBounds3,
  eps = PCG_EPS,
): boolean => {
  for (let i = 0; i < 3; i += 1) {
    const tol = eps * Math.max(1, Math.abs(outer.max[i]! - outer.min[i]!));
    if (inner.min[i]! < outer.min[i]! - tol || inner.max[i]! > outer.max[i]! + tol) return false;
  }
  return true;
};

export const pcgAssertBoundsXzMatch = (
  bounds: PcgBounds3,
  expected: PcgBoundsXz,
  label: string,
): void => {
  const span = Math.max(1, expected.maxX - expected.minX, expected.maxZ - expected.minZ);
  const tol = PCG_EPS * span;
  const ok =
    Math.abs(bounds.min[0] - expected.minX) <= tol &&
    Math.abs(bounds.max[0] - expected.maxX) <= tol &&
    Math.abs(bounds.min[2] - expected.minZ) <= tol &&
    Math.abs(bounds.max[2] - expected.maxZ) <= tol;
  if (!ok) failPcg(`${label} bounds do not match grid coordinates`);
};

export const pcgCanonicalChunkPath = (cx: number, cz: number, kind: PcgArtifactKind): string => {
  if (kind === 'placements')
    return `chunks/c_${pcgNormZero(cx)}_${pcgNormZero(cz)}.placements.json`;
  const fileKey = kind === 'mesh' ? 'glb' : kind;
  return worldChunkFile(pcgNormZero(cx), pcgNormZero(cz), fileKey);
};

export const pcgCanonicalPagePath = (px: number, pz: number): string =>
  `pages/p_${pcgNormZero(px)}_${pcgNormZero(pz)}.page.json`;

export const pcgCanonicalHlodPath = (
  level: number,
  tx: number,
  tz: number,
  kind: PcgArtifactKind,
): string => `tiles/l${level}/t_${pcgNormZero(tx)}_${pcgNormZero(tz)}.${PCG_HLOD_EXT[kind]}`;

export const readPcgArtifactRef = (
  value: unknown,
  label: string,
  parentBounds: PcgBounds3,
): PcgArtifactRef => {
  const rec = checkPcgRecord(value, PCG_ARTIFACT_WIRE, label);
  const kind = rec.kind as PcgArtifactKind;
  const layout = PCG_ARTIFACT_LAYOUTS[kind];
  if (rec.layout !== layout) failPcg(`${label}.layout must be '${layout}' for kind '${kind}'`);
  const path = assertPcgSafePath(rec.path, `${label}.path`);
  const byteLength = assertPcgU32(rec.byteLength, `${label}.byteLength`);
  if (byteLength === 0) failPcg(`${label}.byteLength must be positive`);
  const digest = assertPcgDigest(rec.digest, `${label}.digest`);
  const bounds = pcgValidateBounds3(rec.boundsMin, rec.boundsMax, `${label}.bounds`);
  if (!pcgContainsBounds3(parentBounds, bounds))
    failPcg(`${label} bounds exceed parent tile bounds`);
  return {
    kind,
    path,
    layout,
    codec: rec.codec as PcgCodec,
    byteLength,
    digest,
    boundsMin: bounds.min,
    boundsMax: bounds.max,
  };
};

export function readPcgArtifactList(
  value: unknown,
  label: string,
  parentBounds: PcgBounds3,
  isChunk: boolean,
): readonly PcgArtifactRef[] {
  if (!Array.isArray(value) || value.length === 0)
    failPcg(`${label} must be a non-empty artifact array`);
  const out: PcgArtifactRef[] = [];
  const kinds = new Set<PcgArtifactKind>();
  const paths = new Set<string>();
  for (let i = 0; i < value.length; i += 1) {
    const art = readPcgArtifactRef(value[i], `${label}[${i}]`, parentBounds);
    if (i > 0 && out[i - 1]!.kind >= art.kind)
      failPcg(`${label} artifacts must be sorted and unique by kind`);
    if (paths.has(art.path)) failPcg(`${label} has duplicate artifact path '${art.path}'`);
    kinds.add(art.kind);
    paths.add(art.path);
    out.push(art);
  }
  if (isChunk) {
    for (const req of PCG_CHUNK_REQUIRED_KINDS) {
      if (!kinds.has(req)) failPcg(`${label} is missing required chunk artifact '${req}'`);
    }
  } else if (!kinds.has('mesh')) {
    failPcg(`${label} HLOD tile requires a 'mesh' artifact`);
  }
  for (const [a, b] of PCG_ARTIFACT_DEPS) {
    if (kinds.has(a) && !kinds.has(b)) failPcg(`${label} artifact '${a}' requires paired '${b}'`);
  }
  return out;
}

const formatCanonicalJson = (value: unknown): string => {
  if (value === null || typeof value === 'boolean' || typeof value === 'string')
    return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) failPcg('canonical JSON rejects non-finite numbers');
    return String(pcgNormZero(value));
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => formatCanonicalJson(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const rec = value as Readonly<Record<string, unknown>>;
    const keys = Object.keys(rec).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${formatCanonicalJson(rec[k])}`).join(',')}}`;
  }
  return failPcg(`canonical JSON rejects value of type ${typeof value}`);
};

/** Deterministic key-sorted UTF-8 JSON bytes shared verbatim between JS and Rust. */
export const encodePcgCanonicalJson = (value: unknown): Uint8Array =>
  UTF8_ENCODER.encode(formatCanonicalJson(value));

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));

/** Pure dependency-free FIPS 180-4 SHA-256 returning lowercase 64-char hex. */
export const pcgSha256Hex = (bytes: Uint8Array): string => {
  const bitLen = bytes.byteLength * 8;
  const paddedLen = Math.ceil((bytes.byteLength + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.byteLength] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);
  let [h0, h1, h2, h3, h4, h5, h6, h7] = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ];
  const w = new Uint32Array(64);
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = [h0, h1, h2, h3, h4, h5, h6, h7];
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const t1 = (h + S1 + ((e & f) ^ (~e & g)) + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const t2 = (S0 + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      [h, g, f, e, d, c, b, a] = [g, f, e, (d + t1) >>> 0, c, b, a, (t1 + t2) >>> 0];
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, '0')).join('');
};

/**
 * Canonical, host-independent terrain layer reachability index, coherent
 * multi-channel remap proof, and mip-chain generator (sRGB alpha-weighted,
 * linear data, and renormalized tangent normals).
 */

export type TerrainChannelMode = 'srgb' | 'linear' | 'normal';

export interface TerrainMipLevel {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

export interface TerrainLayerIndex {
  readonly sourceCols: number;
  readonly sourceRows: number;
  readonly tilePx: number;
  readonly sourceLayerCount: number;
  readonly layerCount: number;
  readonly mipLevels: number;
  /** Sorted, unique source atlas slot indices referenced by reachable world geometry and shaders. */
  readonly sourceLayers: readonly number[];
  /** Inverse table mapping a source atlas slot index to its compact layer index (`-1` if unused). */
  readonly remapTable: readonly number[];
  /** Sorted distinct logical lookup categories observed while building this index. */
  readonly sources: readonly string[];
}

export interface TerrainLayerRemapProof {
  readonly totalLookups: number;
  readonly resolvedLookups: number;
  readonly unresolved: readonly number[];
  readonly ok: boolean;
}

interface GltfMeshoptExt {
  readonly buffer: number;
  readonly byteOffset?: number;
  readonly byteLength: number;
  readonly byteStride: number;
  readonly count: number;
  readonly mode: 'ATTRIBUTES' | 'TRIANGLES' | 'INDICES';
  readonly filter?: string;
}

interface GltfBufferView {
  readonly buffer: number;
  readonly byteOffset?: number;
  readonly byteLength: number;
  readonly byteStride?: number;
  readonly extensions?: { readonly EXT_meshopt_compression?: GltfMeshoptExt };
}

interface GltfAccessor {
  readonly bufferView?: number;
  readonly byteOffset?: number;
  readonly componentType: number;
  readonly count: number;
  readonly type: string;
  readonly normalized?: boolean;
}

interface GltfPrimitive {
  readonly attributes: Readonly<Record<string, number>>;
  readonly material?: number;
}

interface GltfTerrainExtras {
  readonly cols?: number;
  readonly rows?: number;
  readonly tilePx?: number;
  readonly layerCount?: number;
  readonly scatter?: boolean;
  readonly emissiveLayers?: readonly { readonly layer?: number }[];
  readonly layers?: readonly { readonly borderLayer?: number }[];
}

interface GltfScatterExtras {
  readonly source?: readonly [number, number];
  readonly packed?: readonly [number, number];
  readonly slots?: readonly number[];
}

interface GltfMaterial {
  readonly name?: string;
  readonly pbrMetallicRoughness?: {
    readonly baseColorTexture?: { readonly index?: number };
  };
  readonly extras?: {
    readonly ashfoxTerrainArray?: GltfTerrainExtras;
    readonly ashfoxScatterGrid?: GltfScatterExtras;
    readonly ashfoxSss?: { readonly grid?: readonly [number, number] };
  };
}

interface GltfDocument {
  readonly accessors?: readonly GltfAccessor[];
  readonly bufferViews?: readonly GltfBufferView[];
  readonly meshes?: readonly { readonly primitives: readonly GltfPrimitive[] }[];
  readonly materials?: readonly GltfMaterial[];
  readonly textures?: readonly { readonly source?: number }[];
  readonly images?: readonly { readonly uri?: string; readonly name?: string }[];
}

export type MeshoptDecodeFn = (
  target: Uint8Array,
  count: number,
  size: number,
  source: Uint8Array,
  mode: 'ATTRIBUTES' | 'TRIANGLES' | 'INDICES',
  filter?: string,
) => void;

const GLB_MAGIC = 0x46546c67;
const GLB_CHUNK_JSON = 0x4e4f534a;
const GLB_CHUNK_BIN = 0x004e4942;

const compareAsc = (a: number, b: number): number => a - b;
const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Counts full mip chain levels down to `1x1` for a square power-of-two or arbitrary tile size. */
export const terrainMipLevelCount = (tilePx: number): number => {
  if (!Number.isSafeInteger(tilePx) || tilePx <= 0) {
    throw new RangeError(`Invalid terrain tilePx: ${String(tilePx)}`);
  }
  return Math.floor(Math.log2(tilePx)) + 1;
};

const srgbToLinear = (c: number): number =>
  c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);

const linearToSrgb = (c: number): number => {
  const v = c <= 0 ? 0 : c >= 1 ? 1 : c;
  return v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
};

const toByte = (v: number): number => (v <= 0 ? 0 : v >= 1 ? 255 : Math.round(v * 255));

const downsampleSrgb = (
  src: Uint8Array,
  sw: number,
  sh: number,
  dw: number,
  dh: number,
): Uint8Array => {
  const dst = new Uint8Array(dw * dh * 4);
  for (let y = 0; y < dh; y += 1) {
    const sy0 = Math.min(sh - 1, y * 2);
    const sy1 = Math.min(sh - 1, sy0 + 1);
    for (let x = 0; x < dw; x += 1) {
      const sx0 = Math.min(sw - 1, x * 2);
      const sx1 = Math.min(sw - 1, sx0 + 1);
      const i0 = (sy0 * sw + sx0) * 4;
      const i1 = (sy0 * sw + sx1) * 4;
      const i2 = (sy1 * sw + sx0) * 4;
      const i3 = (sy1 * sw + sx1) * 4;
      const taps = [i0, i1, i2, i3];
      let aSum = 0;
      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      for (const idx of taps) {
        const a = src[idx + 3]! / 255;
        aSum += a;
        rSum += srgbToLinear(src[idx]! / 255) * a;
        gSum += srgbToLinear(src[idx + 1]! / 255) * a;
        bSum += srgbToLinear(src[idx + 2]! / 255) * a;
      }
      const out = (y * dw + x) * 4;
      if (aSum > 1e-6) {
        dst[out] = toByte(linearToSrgb(rSum / aSum));
        dst[out + 1] = toByte(linearToSrgb(gSum / aSum));
        dst[out + 2] = toByte(linearToSrgb(bSum / aSum));
      } else {
        let fr = 0;
        let fg = 0;
        let fb = 0;
        for (const idx of taps) {
          fr += srgbToLinear(src[idx]! / 255);
          fg += srgbToLinear(src[idx + 1]! / 255);
          fb += srgbToLinear(src[idx + 2]! / 255);
        }
        dst[out] = toByte(linearToSrgb(fr * 0.25));
        dst[out + 1] = toByte(linearToSrgb(fg * 0.25));
        dst[out + 2] = toByte(linearToSrgb(fb * 0.25));
      }
      dst[out + 3] = toByte(aSum * 0.25);
    }
  }
  return dst;
};

const downsampleLinear = (
  src: Uint8Array,
  sw: number,
  sh: number,
  dw: number,
  dh: number,
): Uint8Array => {
  const dst = new Uint8Array(dw * dh * 4);
  for (let y = 0; y < dh; y += 1) {
    const sy0 = Math.min(sh - 1, y * 2);
    const sy1 = Math.min(sh - 1, sy0 + 1);
    for (let x = 0; x < dw; x += 1) {
      const sx0 = Math.min(sw - 1, x * 2);
      const sx1 = Math.min(sw - 1, sx0 + 1);
      const i0 = (sy0 * sw + sx0) * 4;
      const i1 = (sy0 * sw + sx1) * 4;
      const i2 = (sy1 * sw + sx0) * 4;
      const i3 = (sy1 * sw + sx1) * 4;
      const out = (y * dw + x) * 4;
      for (let c = 0; c < 4; c += 1) {
        dst[out + c] = Math.round(
          (src[i0 + c]! + src[i1 + c]! + src[i2 + c]! + src[i3 + c]!) * 0.25,
        );
      }
    }
  }
  return dst;
};

const downsampleNormal = (
  src: Uint8Array,
  sw: number,
  sh: number,
  dw: number,
  dh: number,
): Uint8Array => {
  const dst = new Uint8Array(dw * dh * 4);
  for (let y = 0; y < dh; y += 1) {
    const sy0 = Math.min(sh - 1, y * 2);
    const sy1 = Math.min(sh - 1, sy0 + 1);
    for (let x = 0; x < dw; x += 1) {
      const sx0 = Math.min(sw - 1, x * 2);
      const sx1 = Math.min(sw - 1, sx0 + 1);
      const i0 = (sy0 * sw + sx0) * 4;
      const i1 = (sy0 * sw + sx1) * 4;
      const i2 = (sy1 * sw + sx0) * 4;
      const i3 = (sy1 * sw + sx1) * 4;
      const taps = [i0, i1, i2, i3];
      let nx = 0;
      let ny = 0;
      let nz = 0;
      let a = 0;
      for (const idx of taps) {
        nx += (src[idx]! / 255) * 2 - 1;
        ny += (src[idx + 1]! / 255) * 2 - 1;
        nz += (src[idx + 2]! / 255) * 2 - 1;
        a += src[idx + 3]!;
      }
      const len = Math.hypot(nx, ny, nz);
      const out = (y * dw + x) * 4;
      if (len > 1e-6) {
        dst[out] = toByte((nx / len) * 0.5 + 0.5);
        dst[out + 1] = toByte((ny / len) * 0.5 + 0.5);
        dst[out + 2] = toByte((nz / len) * 0.5 + 0.5);
      } else {
        dst[out] = 128;
        dst[out + 1] = 128;
        dst[out + 2] = 255;
      }
      dst[out + 3] = Math.round(a * 0.25);
    }
  }
  return dst;
};

/**
 * Generates an aligned mip chain preserving authored level-0 inputs for later art passes.
 * Uses alpha-weighted linear-light filtering for `'srgb'`, linear averaging for `'linear'`
 * (packed height/roughness/AO/metallic), and unit-length vector renormalization for `'normal'`.
 */
export const buildTerrainMipChain = (
  level0Rgba: Uint8Array,
  tilePx: number,
  mode: TerrainChannelMode,
): TerrainMipLevel[] => {
  if (level0Rgba.byteLength !== tilePx * tilePx * 4) {
    throw new RangeError(
      `Expected ${tilePx * tilePx * 4} RGBA bytes for level 0, got ${level0Rgba.byteLength}`,
    );
  }
  const levels: TerrainMipLevel[] = [{ width: tilePx, height: tilePx, data: level0Rgba.slice() }];
  let w = tilePx;
  let h = tilePx;
  while (w > 1 || h > 1) {
    const prev = levels[levels.length - 1]!.data;
    const nw = Math.max(1, w >> 1);
    const nh = Math.max(1, h >> 1);
    const next =
      mode === 'srgb'
        ? downsampleSrgb(prev, w, h, nw, nh)
        : mode === 'normal'
          ? downsampleNormal(prev, w, h, nw, nh)
          : downsampleLinear(prev, w, h, nw, nh);
    levels.push({ width: nw, height: nh, data: next });
    w = nw;
    h = nh;
  }
  return levels;
};

/** Builds a single deterministic compact layer index and coherent inverse remap table. */
export const buildTerrainLayerIndex = (
  sourceCols: number,
  sourceRows: number,
  tilePx: number,
  referencedSlots: Iterable<number>,
  sources: Iterable<string> = [],
): TerrainLayerIndex => {
  if (
    !Number.isSafeInteger(sourceCols) ||
    !Number.isSafeInteger(sourceRows) ||
    sourceCols <= 0 ||
    sourceRows <= 0
  ) {
    throw new RangeError(`Invalid source atlas grid: ${sourceCols}x${sourceRows}`);
  }
  const sourceLayerCount = sourceCols * sourceRows;
  const unique = new Set<number>();
  for (const slot of referencedSlots) {
    if (!Number.isSafeInteger(slot) || slot < 0 || slot >= sourceLayerCount) {
      throw new RangeError(
        `Out-of-range terrain layer slot ${slot} (capacity ${sourceLayerCount})`,
      );
    }
    unique.add(slot);
  }
  if (unique.size === 0) {
    throw new Error('Terrain layer index contains zero reachable layers');
  }
  const sourceLayers = [...unique].sort(compareAsc);
  const remapTable = new Array<number>(sourceLayerCount).fill(-1);
  for (let i = 0; i < sourceLayers.length; i += 1) {
    remapTable[sourceLayers[i]!] = i;
  }
  return {
    sourceCols,
    sourceRows,
    tilePx,
    sourceLayerCount,
    layerCount: sourceLayers.length,
    mipLevels: terrainMipLevelCount(tilePx),
    sourceLayers,
    remapTable,
    sources: [...new Set(sources)].sort(compareText),
  };
};

/** Proves every logical source-layer lookup resolves to a valid compact layer index. */
export const proveLayerRemapTotality = (
  index: TerrainLayerIndex,
  lookups: Iterable<number>,
): TerrainLayerRemapProof => {
  let totalLookups = 0;
  let resolvedLookups = 0;
  const unresolved = new Set<number>();
  for (const slot of lookups) {
    totalLookups += 1;
    const mapped =
      Number.isSafeInteger(slot) && slot >= 0 && slot < index.remapTable.length
        ? index.remapTable[slot]!
        : -1;
    if (mapped >= 0 && mapped < index.layerCount && index.sourceLayers[mapped] === slot) {
      resolvedLookups += 1;
    } else {
      unresolved.add(slot);
    }
  }
  const bad = [...unresolved].sort(compareAsc);
  return { totalLookups, resolvedLookups, unresolved: bad, ok: bad.length === 0 };
};

/** Extracts one square RGBA slice from a packed 2D source atlas. */
export const extractTerrainLayerSlice = (
  rgba: Uint8Array,
  srcWidth: number,
  srcHeight: number,
  cols: number,
  tilePx: number,
  slot: number,
): Uint8Array => {
  const x0 = (slot % cols) * tilePx;
  const y0 = Math.floor(slot / cols) * tilePx;
  if (x0 + tilePx > srcWidth || y0 + tilePx > srcHeight) {
    throw new RangeError(`Terrain layer ${slot} exceeds atlas ${srcWidth}x${srcHeight}`);
  }
  const out = new Uint8Array(tilePx * tilePx * 4);
  const srcStride = srcWidth * 4;
  const dstStride = tilePx * 4;
  for (let y = 0; y < tilePx; y += 1) {
    const srcOff = (y0 + y) * srcStride + x0 * 4;
    out.set(rgba.subarray(srcOff, srcOff + dstStride), y * dstStride);
  }
  return out;
};

const parseGlb = (bytes: Uint8Array): { doc: GltfDocument; bin: Uint8Array } | null => {
  if (bytes.byteLength < 20) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== GLB_MAGIC) return null;
  const jsonLen = view.getUint32(12, true);
  if (view.getUint32(16, true) !== GLB_CHUNK_JSON || 20 + jsonLen > bytes.byteLength) return null;
  const doc = JSON.parse(
    new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen)),
  ) as GltfDocument;
  const binHeader = 20 + jsonLen;
  if (binHeader + 8 <= bytes.byteLength) {
    const binLen = view.getUint32(binHeader, true);
    if (
      view.getUint32(binHeader + 4, true) === GLB_CHUNK_BIN &&
      binHeader + 8 + binLen <= bytes.byteLength
    ) {
      return { doc, bin: bytes.subarray(binHeader + 8, binHeader + 8 + binLen) };
    }
  }
  return { doc, bin: new Uint8Array(0) };
};

const decodeBufferView = (
  bv: GltfBufferView,
  bin: Uint8Array,
  meshoptDecode?: MeshoptDecodeFn,
): Uint8Array => {
  const ext = bv.extensions?.EXT_meshopt_compression;
  if (!ext) {
    const start = bv.byteOffset ?? 0;
    return bin.subarray(start, start + bv.byteLength);
  }
  if (!meshoptDecode) {
    throw new Error('Encountered EXT_meshopt_compression bufferView without a decoder');
  }
  const start = ext.byteOffset ?? 0;
  const src = bin.subarray(start, start + ext.byteLength);
  const out = new Uint8Array(ext.count * ext.byteStride);
  meshoptDecode(out, ext.count, ext.byteStride, src, ext.mode, ext.filter);
  return out;
};

const readVec2Stream = (
  doc: GltfDocument,
  bin: Uint8Array,
  accessorIndex: number,
  cache: Map<number, Uint8Array>,
  meshoptDecode?: MeshoptDecodeFn,
): { count: number; read: (i: number, c: 0 | 1) => number } => {
  const acc = doc.accessors?.[accessorIndex];
  if (!acc || acc.bufferView === undefined || acc.type !== 'VEC2') {
    throw new Error(`Invalid VEC2 accessor ${accessorIndex}`);
  }
  const bv = doc.bufferViews?.[acc.bufferView];
  if (!bv) throw new Error(`Missing bufferView ${acc.bufferView}`);
  let raw = cache.get(acc.bufferView);
  if (!raw) {
    raw = decodeBufferView(bv, bin, meshoptDecode);
    cache.set(acc.bufferView, raw);
  }
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const base = acc.byteOffset ?? 0;
  const elemSize = acc.componentType === 5126 ? 4 : acc.componentType === 5123 ? 2 : 1;
  const stride = bv.byteStride || elemSize * 2;
  const norm = acc.normalized === true;
  const read = (i: number, c: 0 | 1): number => {
    const off = base + i * stride + c * elemSize;
    if (acc.componentType === 5126) return view.getFloat32(off, true);
    if (acc.componentType === 5123) {
      const v = view.getUint16(off, true);
      return norm ? v / 65535 : v;
    }
    const v = view.getUint8(off);
    return norm ? v / 255 : v;
  };
  return { count: acc.count, read };
};

const isTerrainBaseTexture = (doc: GltfDocument, mat: GltfMaterial): boolean => {
  const texIdx = mat.pbrMetallicRoughness?.baseColorTexture?.index;
  if (texIdx === undefined) return false;
  const srcIdx = doc.textures?.[texIdx]?.source;
  if (srcIdx === undefined) return false;
  const img = doc.images?.[srcIdx];
  return img?.name === 'terrain_base' || Boolean(img?.uri?.endsWith('terrain_base.png'));
};

const recordGridSpec = (
  current: { cols: number; rows: number; tilePx: number } | null,
  cols: number,
  rows: number,
  tilePx: number,
  label: string,
): { cols: number; rows: number; tilePx: number } => {
  if (!current) return { cols, rows, tilePx };
  if (current.cols !== cols || current.rows !== rows || current.tilePx !== tilePx) {
    throw new Error(
      `Conflicting terrain atlas grid in ${label}: ${cols}x${rows}@${tilePx} !== ${current.cols}x${current.rows}@${current.tilePx}`,
    );
  }
  return current;
};

const recordArrayMetadataSlots = (
  arr: GltfTerrainExtras,
  used: Set<number>,
  sources: Set<string>,
): void => {
  for (const em of arr.emissiveLayers ?? []) {
    if (typeof em.layer === 'number' && Number.isInteger(em.layer) && em.layer >= 0) {
      used.add(em.layer);
      sources.add('emissive');
    }
  }
  for (const lm of arr.layers ?? []) {
    if (
      typeof lm.borderLayer === 'number' &&
      Number.isInteger(lm.borderLayer) &&
      lm.borderLayer >= 0
    ) {
      used.add(lm.borderLayer);
      sources.add('border');
    }
  }
};

const scanUv0Grid = (
  prim: GltfPrimitive,
  cols: number,
  rows: number,
  doc: GltfDocument,
  bin: Uint8Array,
  bvCache: Map<number, Uint8Array>,
  used: Set<number>,
  meshoptDecode?: MeshoptDecodeFn,
): void => {
  const uv0 = prim.attributes.TEXCOORD_0;
  if (uv0 === undefined) return;
  const stream = readVec2Stream(doc, bin, uv0, bvCache, meshoptDecode);
  for (let i = 0; i < stream.count; i += 1) {
    const u = Math.min(0.999999, Math.max(0, stream.read(i, 0)));
    const v = Math.min(0.999999, Math.max(0, stream.read(i, 1)));
    used.add(Math.floor(u * cols) + Math.floor(v * rows) * cols);
  }
};

const scanTerrainMaterial = (
  mat: GltfMaterial,
  prim: GltfPrimitive,
  doc: GltfDocument,
  bin: Uint8Array,
  bvCache: Map<number, Uint8Array>,
  gridRef: { value: { cols: number; rows: number; tilePx: number } | null },
  used: Set<number>,
  sources: Set<string>,
  label: string,
  meshoptDecode?: MeshoptDecodeFn,
): void => {
  const arr = mat.extras?.ashfoxTerrainArray;
  if (arr?.cols && arr.rows && arr.tilePx) {
    gridRef.value = recordGridSpec(gridRef.value, arr.cols, arr.rows, arr.tilePx, label);
    recordArrayMetadataSlots(arr, used, sources);
    if (arr.scatter) {
      sources.add('scatter');
      scanUv0Grid(prim, arr.cols, arr.rows, doc, bin, bvCache, used, meshoptDecode);
      return;
    }
    sources.add('terrain');
    const uv1 = prim.attributes.TEXCOORD_1;
    if (uv1 !== undefined) {
      const stream = readVec2Stream(doc, bin, uv1, bvCache, meshoptDecode);
      for (let i = 0; i < stream.count; i += 1) used.add(Math.round(stream.read(i, 1) * 255));
    }
    return;
  }
  if (!isTerrainBaseTexture(doc, mat)) return;
  const scatter = mat.extras?.ashfoxScatterGrid;
  if (scatter?.packed) sources.add('scatter');
  if (mat.name === 'world_leaf_block' || mat.extras?.ashfoxSss) sources.add('leaf');
  const cols = scatter?.packed?.[0] ?? mat.extras?.ashfoxSss?.grid?.[0] ?? gridRef.value?.cols;
  const rows = scatter?.packed?.[1] ?? mat.extras?.ashfoxSss?.grid?.[1] ?? gridRef.value?.rows;
  if (!cols || !rows) return;
  scanUv0Grid(prim, cols, rows, doc, bin, bvCache, used, meshoptDecode);
};

const scanGlbPrimitives = (
  entry: { doc: GltfDocument; bin: Uint8Array; label: string },
  gridRef: { value: { cols: number; rows: number; tilePx: number } | null },
  used: Set<number>,
  sources: Set<string>,
  meshoptDecode?: MeshoptDecodeFn,
): void => {
  const bvCache = new Map<number, Uint8Array>();
  for (const mesh of entry.doc.meshes ?? []) {
    for (const prim of mesh.primitives) {
      const mat = prim.material !== undefined ? entry.doc.materials?.[prim.material] : undefined;
      if (!mat) continue;
      scanTerrainMaterial(
        mat,
        prim,
        entry.doc,
        entry.bin,
        bvCache,
        gridRef,
        used,
        sources,
        entry.label,
        meshoptDecode,
      );
    }
  }
};

/**
 * Extracts the deterministic compact terrain layer index from the union of all reachable
 * GLB artifacts (chunks, HLOD, sides, strata, variants, shaders) in a world bundle.
 * Returns `null` when the world declares no terrain array materials.
 */
export const extractReachableWorldLayerIndex = (
  glbs: readonly (readonly [path: string, bytes: Uint8Array])[],
  options?: {
    readonly meshoptDecode?: MeshoptDecodeFn;
    readonly extraSlots?: Iterable<number>;
  },
): TerrainLayerIndex | null => {
  const sorted = [...glbs].sort(([a], [b]) => compareText(a, b));
  const gridRef: { value: { cols: number; rows: number; tilePx: number } | null } = { value: null };
  const used = new Set<number>(options?.extraSlots ?? []);
  const sources = new Set<string>();
  const deferred: { doc: GltfDocument; bin: Uint8Array; label: string }[] = [];
  for (const [label, bytes] of sorted) {
    const parsed = parseGlb(bytes);
    if (!parsed) continue;
    const entry = { ...parsed, label };
    let hasTerrain = false;
    for (const mat of entry.doc.materials ?? []) {
      const arr = mat.extras?.ashfoxTerrainArray;
      if (!arr?.cols || !arr.rows || !arr.tilePx) continue;
      gridRef.value = recordGridSpec(gridRef.value, arr.cols, arr.rows, arr.tilePx, label);
      hasTerrain = true;
    }
    if (hasTerrain) scanGlbPrimitives(entry, gridRef, used, sources, options?.meshoptDecode);
    else if ((entry.doc.materials ?? []).some((m) => isTerrainBaseTexture(entry.doc, m))) {
      deferred.push(entry);
    }
  }
  if (!gridRef.value) return null;
  for (const entry of deferred) {
    scanGlbPrimitives(entry, gridRef, used, sources, options?.meshoptDecode);
  }
  const index = buildTerrainLayerIndex(
    gridRef.value.cols,
    gridRef.value.rows,
    gridRef.value.tilePx,
    used,
    sources,
  );
  const proof = proveLayerRemapTotality(index, used);
  if (!proof.ok) {
    throw new Error(
      `Terrain layer remap totality failed for slots: ${proof.unresolved.join(', ')}`,
    );
  }
  return index;
};

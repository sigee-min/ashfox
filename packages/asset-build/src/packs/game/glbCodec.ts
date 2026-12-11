import {
  decodeMeshoptGltfView,
  encodeGlbContainer,
  encodeMeshoptGltfView,
  parseGlbContainer,
  type MeshoptViewSpec,
} from '@ashfox/engine-core/exports/nonWorld';
import { align4, clamp01 } from '@ashfox/internal-contracts';

export interface GlbBufferView {
  buffer?: number;
  byteOffset?: number;
  byteLength: number;
  byteStride?: number;
  target?: number;
  extensions?: {
    EXT_meshopt_compression?: {
      buffer: number;
      byteOffset: number;
      byteLength: number;
      byteStride: number;
      count: number;
      mode: string;
      filter?: string;
    };
  };
}

interface GlbImage {
  bufferView?: number;
  uri?: string;
  mimeType?: string;
  name?: string;
}

export interface GlbSampler {
  magFilter?: number;
  minFilter?: number;
  wrapS?: number;
  wrapT?: number;
}

interface GlbTexture {
  sampler?: number;
  source?: number;
  name?: string;
  extensions?: Record<string, { source?: number } & Record<string, unknown>>;
}

export interface GlbTextureTransform {
  offset?: [number, number];
  scale?: [number, number];
  rotation?: number;
}

export interface GlbTextureInfo {
  index: number;
  texCoord?: number;
  scale?: number;
  strength?: number;
  extensions?: {
    KHR_texture_transform?: GlbTextureTransform;
    [key: string]: unknown;
  };
}

export interface GlbMaterial {
  name?: string;
  pbrMetallicRoughness?: {
    baseColorTexture?: GlbTextureInfo;
    baseColorFactor?: [number, number, number, number];
    metallicRoughnessTexture?: GlbTextureInfo;
    metallicFactor?: number;
    roughnessFactor?: number;
  };
  normalTexture?: GlbTextureInfo;
  occlusionTexture?: GlbTextureInfo;
  emissiveTexture?: GlbTextureInfo;
  emissiveFactor?: [number, number, number];
  alphaMode?: 'OPAQUE' | 'MASK' | 'BLEND';
  alphaCutoff?: number;
  doubleSided?: boolean;
  extensions?: Record<string, unknown>;
  extras?: Record<string, unknown>;
}

export interface GlbPrimitive {
  attributes: Record<string, number>;
  indices?: number;
  material?: number;
  mode?: number;
  extensions?: {
    KHR_materials_variants?: {
      mappings?: Array<{ material?: number; variants?: number[] }>;
    };
    [key: string]: unknown;
  };
}

interface GlbMesh {
  name?: string;
  primitives: GlbPrimitive[];
}

interface GlbAccessor {
  bufferView?: number;
  byteOffset?: number;
  componentType?: number;
  normalized?: boolean;
  count?: number;
  type?: string;
  min?: number[];
  max?: number[];
  sparse?: { indices?: { bufferView: number }; values?: { bufferView: number } };
}

export interface GlbJson {
  buffers?: Array<{ byteLength: number; uri?: string }>;
  bufferViews?: GlbBufferView[];
  accessors?: GlbAccessor[];
  images?: GlbImage[];
  samplers?: GlbSampler[];
  textures?: GlbTexture[];
  materials?: GlbMaterial[];
  meshes?: GlbMesh[];
  skins?: unknown[];
  animations?: unknown[];
  extensionsUsed?: string[];
  extensionsRequired?: string[];
}

export const parseGlb = (bytes: Uint8Array): { gltf: GlbJson; binChunk: Uint8Array } | null =>
  parseGlbContainer<GlbJson>(bytes);

export const encodeGlb = (gltf: GlbJson, binChunk: Uint8Array): Uint8Array =>
  encodeGlbContainer(gltf, binChunk);

export const relativePackUri = (glbPath: string, targetPath: string): string => {
  const slash = glbPath.lastIndexOf('/');
  if (slash < 0) return targetPath;
  return `${'../'.repeat(glbPath.slice(0, slash).split('/').length)}${targetPath}`;
};

const collectRetainedViews = (gltf: GlbJson): Set<number> => {
  const used = new Set<number>();
  for (const acc of gltf.accessors ?? []) {
    if (acc.bufferView !== undefined) used.add(acc.bufferView);
    if (acc.sparse?.indices) used.add(acc.sparse.indices.bufferView);
    if (acc.sparse?.values) used.add(acc.sparse.values.bufferView);
  }
  for (const img of gltf.images ?? []) if (img.bufferView !== undefined) used.add(img.bufferView);
  return used;
};

const appendBinSlice = (
  chunks: Uint8Array[],
  cursor: { len: number },
  slice: Uint8Array,
): number => {
  const aligned = align4(cursor.len);
  if (aligned > cursor.len) chunks.push(new Uint8Array(aligned - cursor.len));
  chunks.push(slice);
  cursor.len = aligned + slice.byteLength;
  return aligned;
};

const remapAccessorAndImageViews = (gltf: GlbJson, remap: ReadonlyMap<number, number>): void => {
  for (const acc of gltf.accessors ?? []) {
    if (acc.bufferView !== undefined) acc.bufferView = remap.get(acc.bufferView)!;
    if (acc.sparse?.indices) {
      acc.sparse.indices.bufferView = remap.get(acc.sparse.indices.bufferView)!;
    }
    if (acc.sparse?.values) acc.sparse.values.bufferView = remap.get(acc.sparse.values.bufferView)!;
  }
  for (const img of gltf.images ?? []) {
    if (img.bufferView !== undefined) img.bufferView = remap.get(img.bufferView)!;
  }
};

const sliceBinRange = (
  binChunk: Uint8Array,
  extraChunks: ReadonlyMap<number, Uint8Array> | undefined,
  start: number,
  byteLength: number,
): Uint8Array => {
  if (start + byteLength <= binChunk.byteLength) {
    return binChunk.subarray(start, start + byteLength);
  }
  const chunk = extraChunks?.get(start);
  if (!chunk || chunk.byteLength !== byteLength) {
    throw new Error(`Missing GLB deferred BIN range at ${start} (${byteLength} bytes)`);
  }
  return chunk;
};

export const compactBufferViews = (
  gltf: GlbJson,
  binChunk: Uint8Array,
  extraChunks?: ReadonlyMap<number, Uint8Array>,
): Uint8Array => {
  const used = collectRetainedViews(gltf);
  const remap = new Map<number, number>();
  const kept: GlbBufferView[] = [];
  const chunks: Uint8Array[] = [];
  const cursor = { len: 0 };
  (gltf.bufferViews ?? []).forEach((bv, idx) => {
    if (!used.has(idx)) return;
    remap.set(idx, kept.length);
    const meshopt = bv.extensions?.EXT_meshopt_compression;
    if (meshopt && meshopt.buffer === 0) {
      const slice = sliceBinRange(binChunk, extraChunks, meshopt.byteOffset, meshopt.byteLength);
      kept.push({
        ...bv,
        extensions: {
          EXT_meshopt_compression: {
            ...meshopt,
            byteOffset: appendBinSlice(chunks, cursor, slice),
          },
        },
      });
    } else if ((bv.buffer ?? 0) === 0) {
      const slice = sliceBinRange(binChunk, extraChunks, bv.byteOffset ?? 0, bv.byteLength);
      kept.push({ ...bv, byteOffset: appendBinSlice(chunks, cursor, slice) });
    } else kept.push(bv);
  });
  remapAccessorAndImageViews(gltf, remap);
  if (kept.length === 0) {
    delete gltf.bufferViews;
    delete gltf.buffers;
    return new Uint8Array(0);
  }
  gltf.bufferViews = kept;
  if (gltf.buffers?.[0]) gltf.buffers[0] = { ...gltf.buffers[0], byteLength: cursor.len };
  const merged = new Uint8Array(cursor.len);
  for (let pos = 0, i = 0; i < chunks.length; pos += chunks[i]!.byteLength, i += 1) {
    merged.set(chunks[i]!, pos);
  }
  return merged;
};

const COMPONENT_BYTES: Record<number, number> = {
  5120: 1,
  5121: 1,
  5122: 2,
  5123: 2,
  5125: 4,
  5126: 4,
};
const TYPE_COMPONENTS: Record<string, number> = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16,
};

export const accessorByteSpan = (gltf: GlbJson, idx: number) => {
  const acc = gltf.accessors?.[idx];
  if (!acc || acc.bufferView === undefined) return null;
  const bv = gltf.bufferViews?.[acc.bufferView];
  if (!bv) return null;
  const stride = bv.extensions?.EXT_meshopt_compression?.byteStride ?? bv.byteStride;
  const comp = COMPONENT_BYTES[acc.componentType ?? 0];
  const elems = TYPE_COMPONENTS[acc.type ?? ''];
  const known = Boolean(comp && elems && acc.count);
  const start = known ? (acc.byteOffset ?? 0) : 0;
  const elemBytes = known ? comp * elems : bv.byteLength;
  const count = known ? acc.count! : 1;
  return {
    idx,
    bv: acc.bufferView,
    start,
    end: start + (count - 1) * (stride ?? elemBytes) + elemBytes,
    elemBytes,
    stride,
  };
};

const toMeshoptSpec = (
  meshopt: NonNullable<NonNullable<GlbBufferView['extensions']>['EXT_meshopt_compression']>,
): MeshoptViewSpec => ({
  count: meshopt.count,
  byteStride: meshopt.byteStride,
  mode: meshopt.mode as MeshoptViewSpec['mode'],
  ...(meshopt.filter ? { filter: meshopt.filter as MeshoptViewSpec['filter'] } : {}),
});

const decodeViewBytes = (bv: GlbBufferView, binChunk: Uint8Array): Uint8Array | null => {
  const meshopt = bv.extensions?.EXT_meshopt_compression;
  if (!meshopt) {
    const start = bv.byteOffset ?? 0;
    return binChunk.subarray(start, start + bv.byteLength);
  }
  if (meshopt.buffer !== 0) return null;
  const compressed = binChunk.subarray(meshopt.byteOffset, meshopt.byteOffset + meshopt.byteLength);
  return decodeMeshoptGltfView(compressed, toMeshoptSpec(meshopt));
};

const isSupportedVec2Accessor = (acc: NonNullable<GlbJson['accessors']>[number]): boolean =>
  acc.bufferView !== undefined &&
  !acc.sparse &&
  acc.type === 'VEC2' &&
  Boolean(acc.count) &&
  (acc.componentType === 5126 || (acc.componentType === 5123 && Boolean(acc.normalized)));

const resolveVec2AccessorLayout = (gltf: GlbJson, accessorIdx: number) => {
  const acc = gltf.accessors?.[accessorIdx];
  if (!acc || !isSupportedVec2Accessor(acc)) return null;
  const bv = gltf.bufferViews?.[acc.bufferView!];
  const meshopt = bv?.extensions?.EXT_meshopt_compression;
  if (!bv || (meshopt ? meshopt.buffer !== 0 : (bv.buffer ?? 0) !== 0)) return null;
  const compSize = acc.componentType === 5126 ? 4 : 2;
  return {
    acc,
    bv,
    meshopt,
    count: acc.count!,
    isFloat: acc.componentType === 5126,
    stride: meshopt?.byteStride ?? bv.byteStride ?? compSize * 2,
    baseOffset: acc.byteOffset ?? 0,
  };
};

type Vec2Layout = NonNullable<ReturnType<typeof resolveVec2AccessorLayout>>;

const readVec2Bytes = (layout: Vec2Layout, raw: Uint8Array): Float32Array => {
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const out = new Float32Array(layout.count * 2);
  for (let i = 0; i < layout.count; i += 1) {
    const off = layout.baseOffset + i * layout.stride;
    out[i * 2] = layout.isFloat ? view.getFloat32(off, true) : view.getUint16(off, true) / 65535;
    out[i * 2 + 1] = layout.isFloat
      ? view.getFloat32(off + 4, true)
      : view.getUint16(off + 2, true) / 65535;
  }
  return out;
};

/** Read a VEC2 TEXCOORD accessor (FLOAT, normalized USHORT, or meshopt). */
export const readVec2Accessor = (
  gltf: GlbJson,
  binChunk: Uint8Array,
  accessorIdx: number,
): Float32Array | null => {
  const layout = resolveVec2AccessorLayout(gltf, accessorIdx);
  if (!layout) return null;
  const raw = decodeViewBytes(layout.bv, binChunk);
  return raw ? readVec2Bytes(layout, raw) : null;
};

const patchVec2Bytes = (
  bytes: Uint8Array,
  count: number,
  stride: number,
  baseOffset: number,
  isFloat: boolean,
  uvs: Float32Array,
): { min: [number, number]; max: [number, number] } => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let minU = Number.POSITIVE_INFINITY;
  let minV = Number.POSITIVE_INFINITY;
  let maxU = Number.NEGATIVE_INFINITY;
  let maxV = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < count; i += 1) {
    const u = uvs[i * 2]!;
    const v = uvs[i * 2 + 1]!;
    const outU = isFloat ? u : Math.round(clamp01(u) * 65535);
    const outV = isFloat ? v : Math.round(clamp01(v) * 65535);
    minU = Math.min(minU, outU);
    minV = Math.min(minV, outV);
    maxU = Math.max(maxU, outU);
    maxV = Math.max(maxV, outV);
    const off = baseOffset + i * stride;
    if (isFloat) {
      view.setFloat32(off, outU, true);
      view.setFloat32(off + 4, outV, true);
    } else {
      view.setUint16(off, outU, true);
      view.setUint16(off + 2, outV, true);
    }
  }
  return { min: [minU, minV], max: [maxU, maxV] };
};

/** Append remapped UVs without changing an aliased source accessor. */
export const appendVec2Accessor = (
  gltf: GlbJson,
  uvs: Float32Array,
  append: (bytes: Uint8Array) => number,
): number => {
  const bytes = new Uint8Array(uvs.byteLength);
  const count = uvs.length / 2;
  const bounds = patchVec2Bytes(bytes, count, 8, 0, true, uvs);
  const views = (gltf.bufferViews ??= []);
  const bufferView = views.length;
  views.push({ buffer: 0, byteOffset: append(bytes), byteLength: bytes.byteLength, target: 34962 });
  const accessors = (gltf.accessors ??= []);
  const idx = accessors.length;
  accessors.push({ bufferView, componentType: 5126, count, type: 'VEC2', ...bounds });
  return idx;
};

const appendRewrittenView = (
  bv: GlbBufferView,
  raw: Uint8Array,
  append: (bytes: Uint8Array) => number,
): void => {
  const meshopt = bv.extensions?.EXT_meshopt_compression;
  if (!meshopt) {
    bv.byteOffset = append(raw);
    return;
  }
  const encoded = encodeMeshoptGltfView(raw, toMeshoptSpec(meshopt));
  if (!encoded) throw new Error('Cannot recompress rewritten GLB UV bufferView');
  meshopt.byteOffset = append(encoded);
  meshopt.byteLength = encoded.byteLength;
};

type Vec2Rewrite = (
  accessorIdx: number,
  raw: Float32Array,
  exclusive: boolean,
) => Float32Array | undefined;

const allowsViewMutation = (bv: GlbBufferView): boolean => {
  const meshopt = bv.extensions?.EXT_meshopt_compression;
  return (
    !meshopt || (meshopt.mode === 'ATTRIBUTES' && (!meshopt.filter || meshopt.filter === 'NONE'))
  );
};

const rewriteVec2View = (
  binChunk: Uint8Array,
  layouts: ReadonlyMap<number, Vec2Layout>,
  nonExclusive: ReadonlySet<number>,
  allowMutation: boolean,
  rewrite: Vec2Rewrite,
  append: (bytes: Uint8Array) => number,
): void => {
  const bv = layouts.values().next().value!.bv;
  const raw = decodeViewBytes(bv, binChunk);
  if (!raw) throw new Error('Cannot decode GLB UV bufferView');
  let edited: Uint8Array | undefined;
  for (const [idx, layout] of layouts) {
    const exclusive = allowMutation && !nonExclusive.has(idx);
    const uvs = rewrite(idx, readVec2Bytes(layout, raw), exclusive);
    if (!uvs) continue;
    edited ??= layout.meshopt ? raw : new Uint8Array(raw);
    const bounds = patchVec2Bytes(
      edited,
      layout.count,
      layout.stride,
      layout.baseOffset,
      layout.isFloat,
      uvs,
    );
    if (layout.acc.min) layout.acc.min = bounds.min;
    if (layout.acc.max) layout.acc.max = bounds.max;
  }
  if (edited) appendRewrittenView(bv, edited, append);
};

/** Read each source view once, patch its exclusive lanes, and defer one payload per edited view. */
export const rewriteVec2AccessorViews = (
  gltf: GlbJson,
  binChunk: Uint8Array,
  accessorIndices: Iterable<number>,
  nonExclusive: ReadonlySet<number>,
  rewrite: Vec2Rewrite,
  append: (bytes: Uint8Array) => number,
): void => {
  const byView = new Map<number, Map<number, Vec2Layout>>();
  for (const idx of accessorIndices) {
    const layout = resolveVec2AccessorLayout(gltf, idx);
    if (!layout) throw new Error(`Unsupported GLB UV accessor ${idx}`);
    const viewIdx = layout.acc.bufferView!;
    const group = byView.get(viewIdx) ?? new Map<number, Vec2Layout>();
    group.set(idx, layout);
    byView.set(viewIdx, group);
  }
  for (const [viewIdx, layouts] of byView) {
    const bv = gltf.bufferViews![viewIdx]!;
    rewriteVec2View(binChunk, layouts, nonExclusive, allowsViewMutation(bv), rewrite, append);
  }
};

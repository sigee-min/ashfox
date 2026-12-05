import {
  decodeMeshoptGltfView,
  encodeMeshoptGltfView,
  type MeshoptViewSpec,
} from '@ashfox/engine-core';
import { align4, clamp01, decodeUtf8, encodeUtf8 } from '@ashfox/internal-contracts';
import { stable } from '../../shared/digest';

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

export const parseGlb = (bytes: Uint8Array): { gltf: GlbJson; binChunk: Uint8Array } | null => {
  if (bytes.byteLength < 20) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== 0x46546c67 || view.getUint32(4, true) !== 2) return null;
  const total = Math.min(bytes.byteLength, view.getUint32(8, true));
  let offset = 12;
  let gltf: GlbJson | undefined;
  let binChunk: Uint8Array | undefined;
  while (offset + 8 <= total) {
    const len = view.getUint32(offset, true);
    const type = view.getUint32(offset + 4, true);
    const end = offset + 8 + len;
    if (end > total) return null;
    if (type === 0x4e4f534a && !gltf) {
      gltf = JSON.parse(decodeUtf8(bytes.subarray(offset + 8, end))) as GlbJson;
    } else if (type === 0x004e4942 && !binChunk) {
      // Copy via new Uint8Array(...) because Node Buffer.prototype.slice aliases memory.
      binChunk = new Uint8Array(bytes.subarray(offset + 8, end));
    }
    offset = end;
  }
  return gltf ? { gltf, binChunk: binChunk ?? new Uint8Array(0) } : null;
};

export const encodeGlb = (gltf: GlbJson, binChunk: Uint8Array): Uint8Array => {
  const jsonBytes = encodeUtf8(JSON.stringify(stable(gltf)));
  const jsonLen = align4(jsonBytes.byteLength);
  const binLen = align4(binChunk.byteLength);
  const total = 12 + 8 + jsonLen + (binLen > 0 ? 8 + binLen : 0);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, jsonLen, true);
  view.setUint32(16, 0x4e4f534a, true);
  out.set(jsonBytes, 20);
  out.fill(0x20, 20 + jsonBytes.byteLength, 20 + jsonLen);
  if (binLen > 0) {
    const binStart = 20 + jsonLen;
    view.setUint32(binStart, binLen, true);
    view.setUint32(binStart + 4, 0x004e4942, true);
    out.set(binChunk, binStart + 8);
  }
  return out;
};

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

export const compactBufferViews = (gltf: GlbJson, binChunk: Uint8Array): Uint8Array => {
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
      const slice = binChunk.subarray(meshopt.byteOffset, meshopt.byteOffset + meshopt.byteLength);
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
      const start = bv.byteOffset ?? 0;
      kept.push({
        ...bv,
        byteOffset: appendBinSlice(chunks, cursor, binChunk.subarray(start, start + bv.byteLength)),
      });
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

const accessorByteSpan = (gltf: GlbJson, accIdx: number) => {
  const acc = gltf.accessors?.[accIdx];
  if (!acc || acc.bufferView === undefined) return null;
  const bv = gltf.bufferViews?.[acc.bufferView];
  if (!bv) return null;
  const bvStart = bv.byteOffset ?? 0;
  const comp = COMPONENT_BYTES[acc.componentType ?? 0];
  const elems = TYPE_COMPONENTS[acc.type ?? ''];
  if (!comp || !elems || !acc.count) {
    return {
      bv: acc.bufferView,
      start: bvStart,
      end: bvStart + bv.byteLength,
      relOffset: 0,
      elemBytes: bv.byteLength,
      stride: bv.byteStride,
    };
  }
  const elemBytes = comp * elems;
  const relOffset = acc.byteOffset ?? 0;
  const start = bvStart + relOffset;
  return {
    bv: acc.bufferView,
    start,
    end: start + (acc.count - 1) * (bv.byteStride ?? elemBytes) + elemBytes,
    relOffset,
    elemBytes,
    stride: bv.byteStride,
  };
};

const spansDisjoint = (
  a: NonNullable<ReturnType<typeof accessorByteSpan>>,
  b: NonNullable<ReturnType<typeof accessorByteSpan>>,
): boolean => {
  if (a.bv !== b.bv || a.end <= b.start || b.end <= a.start) return true;
  if (!a.stride || a.stride !== b.stride) return false;
  const laneA = a.relOffset % a.stride;
  const laneB = b.relOffset % b.stride;
  if (laneA + a.elemBytes > a.stride || laneB + b.elemBytes > a.stride) return false;
  return laneA + a.elemBytes <= laneB || laneB + b.elemBytes <= laneA;
};

/** Return true when `accIdx` owns a byte range disjoint from all other accessors and images. */
export const hasExclusiveAccessorSpan = (gltf: GlbJson, accIdx: number): boolean => {
  const target = accessorByteSpan(gltf, accIdx);
  if (!target || (gltf.images ?? []).some((img) => img.bufferView === target.bv)) return false;
  const meshopt = gltf.bufferViews?.[target.bv]?.extensions?.EXT_meshopt_compression;
  if (meshopt && (meshopt.mode !== 'ATTRIBUTES' || (meshopt.filter && meshopt.filter !== 'NONE'))) {
    return false;
  }
  return (gltf.accessors ?? []).every((_, idx) => {
    if (idx === accIdx) return true;
    const other = accessorByteSpan(gltf, idx);
    return !other || spansDisjoint(target, other);
  });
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
  if (!meshopt) return binChunk;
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
    baseOffset: meshopt ? (acc.byteOffset ?? 0) : (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0),
  };
};

/** Read a VEC2 `TEXCOORD_0` accessor into float pairs (supports FLOAT 5126, USHORT 5123 & meshopt). */
export const readVec2Accessor = (
  gltf: GlbJson,
  binChunk: Uint8Array,
  accessorIdx: number,
): Float32Array | null => {
  const layout = resolveVec2AccessorLayout(gltf, accessorIdx);
  if (!layout) return null;
  const raw = decodeViewBytes(layout.bv, binChunk);
  if (!raw) return null;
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

/** Write remapped VEC2 UVs back into an existing accessor bufferView (updating meshopt views too). */
export const writeVec2AccessorInPlace = (
  gltf: GlbJson,
  binChunk: Uint8Array,
  accessorIdx: number,
  uvs: Float32Array,
): Uint8Array => {
  const layout = resolveVec2AccessorLayout(gltf, accessorIdx)!;
  const target = layout.meshopt ? decodeViewBytes(layout.bv, binChunk)! : binChunk;
  const bounds = patchVec2Bytes(
    target,
    layout.count,
    layout.stride,
    layout.baseOffset,
    layout.isFloat,
    uvs,
  );
  if (layout.acc.min && layout.acc.max) {
    layout.acc.min = bounds.min;
    layout.acc.max = bounds.max;
  }
  if (!layout.meshopt) return binChunk;
  const encoded = encodeMeshoptGltfView(target, toMeshoptSpec(layout.meshopt));
  const payload = encoded ?? target;
  const offset = align4(binChunk.byteLength);
  if (encoded) {
    layout.meshopt.byteOffset = offset;
    layout.meshopt.byteLength = encoded.byteLength;
  } else {
    delete layout.bv.extensions?.EXT_meshopt_compression;
    if (layout.bv.extensions && Object.keys(layout.bv.extensions).length === 0) {
      delete layout.bv.extensions;
    }
    layout.bv.byteOffset = offset;
    layout.bv.byteLength = target.byteLength;
  }
  const merged = new Uint8Array(offset + payload.byteLength);
  merged.set(binChunk, 0);
  merged.set(payload, offset);
  return merged;
};

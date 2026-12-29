import { POM_BOUNDS_LAYOUT } from '../../../../library/sdk/spec/surface';
import {
  MAX_DECODED_VIEW_BYTES,
  type GltfAccessor,
  type GltfDocument,
  type GltfImage,
  type GltfKhrTextureTransform,
  type GltfMaterial,
  type GltfMesh,
  type GltfPrimitive,
  type GltfSampler,
  type GltfTexture,
  type GltfTextureInfo,
} from '@ashfox/engine-core/exports/atlas';
import { align4 } from '@ashfox/internal-contracts';
import { fitsRange, rangeKey, type GlbBufferView } from './glbView';

type GlbSampler = Partial<Record<keyof GltfSampler, number>>;
export type GlbTextureTransform = Omit<GltfKhrTextureTransform, 'texCoord'>;
export type GlbTextureInfo = Omit<GltfTextureInfo, 'extensions'> & {
  scale?: number;
  strength?: number;
  extensions?: { KHR_texture_transform?: GlbTextureTransform; [key: string]: unknown };
};
type GlbPbr = Partial<
  Omit<GltfMaterial['pbrMetallicRoughness'], 'baseColorTexture' | 'metallicRoughnessTexture'>
> & { baseColorTexture?: GlbTextureInfo; metallicRoughnessTexture?: GlbTextureInfo };
export type GlbMaterial = Omit<
  GltfMaterial,
  | 'pbrMetallicRoughness'
  | 'normalTexture'
  | 'occlusionTexture'
  | 'emissiveTexture'
  | 'alphaMode'
  | 'extensions'
  | 'extras'
> & {
  pbrMetallicRoughness?: GlbPbr;
  normalTexture?: GlbTextureInfo;
  occlusionTexture?: GlbTextureInfo;
  emissiveTexture?: GlbTextureInfo;
  alphaMode?: 'OPAQUE' | 'MASK' | 'BLEND';
  extensions?: Record<string, unknown>;
  extras?: Record<string, unknown>;
};
export type GlbPrimitive = Omit<GltfPrimitive, 'attributes' | 'mode'> & {
  attributes: Record<string, number>;
  mode?: number;
  extensions?: {
    KHR_materials_variants?: { mappings?: Array<{ material?: number; variants?: number[] }> };
    [key: string]: unknown;
  };
};
type GlbAccessor = Omit<Partial<GltfAccessor>, 'componentType' | 'type'> & {
  componentType?: number;
  type?: string;
  sparse?: { indices?: { bufferView: number }; values?: { bufferView: number } };
};
type GlbImage = Omit<
  Partial<Extract<GltfImage, { bufferView: number }> & Extract<GltfImage, { uri: string }>>,
  'mimeType'
> & { mimeType?: string };
type GlbTexture = Partial<GltfTexture> & {
  extensions?: Record<string, { source?: number } & Record<string, unknown>>;
};
export type GlbJson = Omit<
  Partial<GltfDocument>,
  | 'bufferViews'
  | 'accessors'
  | 'images'
  | 'samplers'
  | 'textures'
  | 'materials'
  | 'meshes'
  | 'skins'
  | 'animations'
  | 'extensionsUsed'
  | 'extensionsRequired'
> & {
  bufferViews?: GlbBufferView[];
  accessors?: GlbAccessor[];
  images?: GlbImage[];
  samplers?: GlbSampler[];
  textures?: GlbTexture[];
  materials?: GlbMaterial[];
  meshes?: Array<Omit<GltfMesh, 'primitives'> & { primitives: GlbPrimitive[] }>;
  skins?: unknown[];
  animations?: unknown[];
  extensionsUsed?: string[];
  extensionsRequired?: string[];
};

export const forEachPrimMaterialRef = (
  prim: GlbPrimitive,
  visit: (matIndex: number, update: (next: number) => void) => void,
): void => {
  if (prim.material !== undefined) visit(prim.material, (next) => (prim.material = next));
  for (const mapping of prim.extensions?.KHR_materials_variants?.mappings ?? []) {
    if (typeof mapping.material === 'number') {
      visit(mapping.material, (next) => (mapping.material = next));
    }
  }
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

class RetainedRanges {
  private readonly offsets = new Map<ArrayBufferLike, Map<string, number>>();
  readonly ranges: { offset: number; bytes: Uint8Array }[] = [];
  byteLength = 0;

  retain(bytes: Uint8Array): number {
    const offsets = this.offsets.get(bytes.buffer) ?? new Map<string, number>();
    const key = rangeKey(bytes);
    const existing = offsets.get(key);
    if (existing !== undefined) return existing;
    const offset = align4(this.byteLength);
    this.byteLength = offset + bytes.byteLength;
    offsets.set(key, offset);
    this.offsets.set(bytes.buffer, offsets);
    this.ranges.push({ offset, bytes });
    return offset;
  }
}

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
  if (!fitsRange(start, byteLength, Number.MAX_SAFE_INTEGER))
    throw new RangeError('Invalid GLB BIN range');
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
) => {
  const used = collectRetainedViews(gltf);
  const remap = new Map<number, number>();
  const kept: GlbBufferView[] = [];
  const plan = new RetainedRanges();
  (gltf.bufferViews ?? []).forEach((bv, idx) => {
    if (!used.has(idx)) return;
    remap.set(idx, kept.length);
    const meshopt = bv.extensions?.EXT_meshopt_compression;
    if (meshopt && meshopt.buffer === 0) {
      const slice = sliceBinRange(binChunk, extraChunks, meshopt.byteOffset, meshopt.byteLength);
      kept.push({
        ...bv,
        extensions: {
          ...bv.extensions,
          EXT_meshopt_compression: {
            ...meshopt,
            byteOffset: plan.retain(slice),
          },
        },
      });
    } else if ((bv.buffer ?? 0) === 0) {
      const slice = sliceBinRange(binChunk, extraChunks, bv.byteOffset ?? 0, bv.byteLength);
      kept.push({ ...bv, byteOffset: plan.retain(slice) });
    } else kept.push(bv);
  });
  remapAccessorAndImageViews(gltf, remap);
  if (kept.length === 0) {
    delete gltf.bufferViews;
    delete gltf.buffers;
    return plan;
  }
  gltf.bufferViews = kept;
  if (gltf.buffers?.[0]) gltf.buffers[0] = { ...gltf.buffers[0], byteLength: plan.byteLength };
  return plan;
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

const isSupportedUvAccessor = (acc: NonNullable<GlbJson['accessors']>[number]): boolean =>
  acc.bufferView !== undefined &&
  !acc.sparse &&
  Number.isSafeInteger(acc.count) &&
  acc.count! > 0 &&
  acc.count! * 8 <= MAX_DECODED_VIEW_BYTES &&
  (acc.type === POM_BOUNDS_LAYOUT.type
    ? acc.componentType === POM_BOUNDS_LAYOUT.componentType &&
      acc.normalized === POM_BOUNDS_LAYOUT.normalized
    : acc.type === 'VEC2' &&
      (acc.componentType === 5126 || (acc.componentType === 5123 && Boolean(acc.normalized))));

const isComponentAligned = (offset: number, viewOffset: number, stride: number, bytes: number) =>
  offset % bytes === 0 && (offset + viewOffset) % bytes === 0 && stride % bytes === 0;

const resolveUvAccessorLayout = (gltf: GlbJson, accessorIdx: number) => {
  const acc = gltf.accessors?.[accessorIdx];
  if (!acc || !isSupportedUvAccessor(acc)) return null;
  const span = accessorByteSpan(gltf, accessorIdx);
  if (!span) return null;
  const bv = gltf.bufferViews![span.bv]!;
  const meshopt = bv.extensions?.EXT_meshopt_compression;
  const stride = span.stride ?? span.elemBytes;
  if (
    !Number.isSafeInteger(stride) ||
    stride < span.elemBytes ||
    stride > 256 ||
    stride % 4 !== 0
  ) {
    return null;
  }
  if (meshopt && bv.byteStride !== undefined && bv.byteStride !== stride) return null;
  if (
    !Number.isSafeInteger(span.start) ||
    span.start < 0 ||
    !isComponentAligned(
      span.start,
      bv.byteOffset ?? 0,
      stride,
      COMPONENT_BYTES[acc.componentType!]!,
    ) ||
    !Number.isSafeInteger(span.end) ||
    span.end > bv.byteLength
  ) {
    return null;
  }
  return {
    acc,
    bv,
    meshopt,
    count: acc.count!,
    isBounds: acc.type === POM_BOUNDS_LAYOUT.type,
    isFloat: acc.componentType === 5126,
    stride,
    baseOffset: span.start,
  };
};

export type UvLayout = NonNullable<ReturnType<typeof resolveUvAccessorLayout>>;

// Keep normalized coordinates at the same precision as chart endpoints until storage.
export const uvComponentReader = (layout: UvLayout, raw: Uint8Array) => {
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  return (i: number, axis: 0 | 1) => {
    const off = layout.baseOffset + i * layout.stride;
    return layout.isFloat
      ? view.getFloat32(off + axis * 4, true)
      : view.getUint16(off + axis * 2, true) / 65535;
  };
};

export const scanVec2 = (
  layout: UvLayout,
  raw: Uint8Array,
  visit: (u: number, v: number, i: number) => void,
): void => {
  const read = uvComponentReader(layout, raw);
  for (let i = 0; i < layout.count; i++) visit(read(i, 0), read(i, 1), i);
};

export const scanChartBounds = (
  layout: UvLayout,
  raw: Uint8Array,
  visit: (u0: number, v0: number, u1: number, v1: number, i: number) => void,
): void => {
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const read = (offset: number) => view.getUint16(offset, true) / POM_BOUNDS_LAYOUT.max;
  for (let i = 0; i < layout.count; i++) {
    const off = layout.baseOffset + i * layout.stride;
    visit(read(off), read(off + 2), read(off + 4), read(off + 6), i);
  }
};

export const groupUvLayouts = (
  gltf: GlbJson,
  accessorIndices: Iterable<number>,
  invalid: (idx: number) => void,
) => {
  const byView = new Map<number, Map<number, UvLayout>>();
  for (const idx of accessorIndices) {
    const layout = resolveUvAccessorLayout(gltf, idx);
    if (!layout) {
      invalid(idx);
      continue;
    }
    const viewIdx = layout.acc.bufferView!;
    const group = byView.get(viewIdx) ?? new Map<number, UvLayout>();
    group.set(idx, layout);
    byView.set(viewIdx, group);
  }
  return byView;
};

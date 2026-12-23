import { align4 } from '@ashfox/internal-contracts';
import type { CubeFaceOcclusion } from '../../../occlusion/cube';
import type {
  CompiledGltf,
  GltfAccessor,
  GltfAnimation,
  GltfBufferView,
  GltfDocument,
  GltfExtensionName,
  GltfImage,
  GltfMaterial,
  GltfMesh,
  GltfNode,
  GltfSampler,
  GltfSkin,
  GltfTexture,
  MegaAtlasRect,
} from '../contract';

export interface GltfSceneCompileOptions {
  writer: GltfBinaryWriter;
  materialByTextureId: ReadonlyMap<string, number>;
  singleSidedMaterialByTextureId: ReadonlyMap<string, number>;
  normalMaterialIndices?: ReadonlySet<number>;
  uvRectByTextureId?: ReadonlyMap<string, MegaAtlasRect>;
  preservePartNodes?: boolean;
  unitScale: number;
  cubeFaceOcclusion?: CubeFaceOcclusion;
}

const MIN_HALF_EXTENT = 1e-6;

export const glbByteLength = (jsonBytes: number, binaryBytes: number): number => {
  const total = 20 + align4(jsonBytes) + (binaryBytes > 0 ? 8 + align4(binaryBytes) : 0);
  const ok = (n: number) => Number.isSafeInteger(n) && n >= 0;
  if (!ok(jsonBytes) || !ok(binaryBytes) || total > 0xffffffff)
    throw new RangeError('GLB length exceeds unsigned 32-bit range');
  return total;
};

const qNorm = (v: number, lo: number, scale: number): number =>
  Math.round(Math.max(lo, Math.min(1, v)) * scale);

/** Single authority for normalized UNSIGNED_BYTE encoding of unit scalars (`_SKY_EDGE` `.x`/`.y`). */
export const quantizeUnitByte = (value: number): number => qNorm(value, 0, 255);

export const ACCESSOR_COMPONENT_COUNTS = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT4: 16,
} as const;

export const componentByteSize = (t: GltfAccessor['componentType']): 1 | 2 | 4 =>
  t === 5120 || t === 5121 ? 1 : t === 5122 || t === 5123 ? 2 : 4;

const ACCESSOR_TYPES = { 1: 'SCALAR', 2: 'VEC2', 3: 'VEC3', 4: 'VEC4', 16: 'MAT4' } as const;

const quantizeScalar = (out: number, norm: boolean, lo: number, scale: number, vs: number) => {
  if (vs === 1) return norm ? qNorm(out, lo, scale) : Math.round(out);
  const v = Math.round(out * vs);
  return norm ? (v <= 0 ? 0 : v >= 1 ? scale : qNorm(v, lo, scale)) : v;
};

const updateBounds = (bounds: AccessorBounds, c: number, out: number): void => {
  bounds.min[c] = Math.min(bounds.min[c]!, out);
  bounds.max[c] = Math.max(bounds.max[c]!, out);
};

const writeFloat32Field = (
  view: DataView,
  values: ArrayLike<number>,
  count: number,
  comps: number,
  rowStride: number,
  offset: number,
  bounds?: AccessorBounds,
): void => {
  for (let v = 0, src = 0; v < count; v += 1) {
    let off = v * rowStride + offset;
    for (let c = 0; c < comps; c += 1, src += 1, off += 4) {
      const out = values[src]!;
      view.setFloat32(off, out, true);
      if (bounds) updateBounds(bounds, c, out);
    }
  }
};

const writeUint32Field = (
  view: DataView,
  values: ArrayLike<number>,
  count: number,
  comps: number,
  rowStride: number,
  offset: number,
  bounds?: AccessorBounds,
): void => {
  for (let v = 0, src = 0; v < count; v += 1) {
    let off = v * rowStride + offset;
    for (let c = 0; c < comps; c += 1, src += 1, off += 4) {
      const out = values[src]!;
      view.setUint32(off, out, true);
      if (bounds) updateBounds(bounds, c, out);
    }
  }
};

const writeQuantizedField = (
  view: DataView,
  values: ArrayLike<number>,
  count: number,
  comps: number,
  type: 5120 | 5121 | 5122 | 5123,
  norm: boolean,
  rowStride: number,
  offset: number,
  valueScale: number,
  bounds?: AccessorBounds,
): void => {
  const step = type === 5120 || type === 5121 ? 1 : 2;
  const lo = type === 5122 || type === 5120 ? -1 : 0;
  const scale = type === 5123 ? 65535 : type === 5122 ? 32767 : type === 5121 ? 255 : 127;
  const setter =
    type === 5123
      ? (o: number, val: number) => view.setUint16(o, val, true)
      : type === 5122
        ? (o: number, val: number) => view.setInt16(o, val, true)
        : type === 5121
          ? (o: number, val: number) => view.setUint8(o, val)
          : (o: number, val: number) => view.setInt8(o, val);
  for (let v = 0, src = 0; v < count; v += 1) {
    let off = v * rowStride + offset;
    for (let c = 0; c < comps; c += 1, src += 1, off += step) {
      const out = quantizeScalar(values[src]!, norm, lo, scale, valueScale);
      setter(off, out);
      if (bounds) updateBounds(bounds, c, out);
    }
  }
};

const writeField = (
  view: DataView,
  values: ArrayLike<number>,
  count: number,
  comps: number,
  type: GltfAccessor['componentType'],
  norm: boolean,
  bounds?: AccessorBounds,
  offset = 0,
  stride = 0,
  valueScale = 1,
): void => {
  const step = componentByteSize(type);
  const rowStride = stride || comps * step;
  if (type === 5126) writeFloat32Field(view, values, count, comps, rowStride, offset, bounds);
  else if (type === 5125) writeUint32Field(view, values, count, comps, rowStride, offset, bounds);
  else
    writeQuantizedField(
      view,
      values,
      count,
      comps,
      type,
      norm,
      rowStride,
      offset,
      valueScale,
      bounds,
    );
};

const allMatch = (values: ArrayLike<number>, pred: (v: number) => boolean): boolean => {
  for (let i = 0; i < values.length; i += 1) if (!pred(values[i]!)) return false;
  return true;
};

const allFinite = (v: ArrayLike<number>): boolean => {
  for (let i = 0; i < v.length; i += 1) if (!Number.isFinite(v[i]!)) return false;
  return true;
};
const allNormalizedSigned = (v: ArrayLike<number>): boolean => {
  for (let i = 0; i < v.length; i += 1) {
    const x = v[i]!;
    if (!Number.isFinite(x) || x < -1.000001 || x > 1.000001) return false;
  }
  return true;
};
export type UvEncoding = 'normalized' | 'integer' | 'float';
const hasValueAbove = (v: ArrayLike<number>, limit: number): boolean =>
  !allMatch(v, (x) => x <= limit);

/** Single-pass classifier for UV packing; when `uvScale !== 1`, checks `Math.round(v * uvScale)`. */
export const classifyUvEncoding = (
  uvs: ArrayLike<number>,
  uvScale = 1,
): { readonly encoding: UvEncoding; readonly exact: boolean } => {
  let [norm, intFit, exact] = [true, true, true];
  const unscaled = uvScale === 1;
  for (let i = 0; i < uvs.length; i += 1) {
    const scaled = unscaled ? uvs[i]! : uvs[i]! * uvScale;
    const x = unscaled ? scaled : Math.round(scaled);
    if (exact && x !== scaled) exact = false;
    if (!Number.isFinite(x)) return { encoding: 'float', exact };
    if (norm) norm = unscaled ? x >= -0.000001 && x <= 1.000001 : x === 0 || x === 1;
    if (intFit) {
      intFit = unscaled
        ? norm
          ? x <= 1e-5 || x >= 1 - 1e-5
          : x >= -1e-5 && x <= 65535 + 1e-5 && Math.abs(x - Math.round(x)) <= 1e-5
        : x >= 0 && x <= 65535;
    }
    if (!norm && !intFit) return { encoding: 'float', exact };
  }
  return { encoding: norm ? 'normalized' : 'integer', exact };
};

export interface PositionBounds {
  readonly center: readonly [number, number, number];
  readonly halfExtent: readonly [number, number, number];
}

export interface UvTransform {
  readonly offset: readonly [number, number];
  readonly scale: readonly [number, number];
}

const DEFAULT_BOUNDS: PositionBounds = { center: [0, 0, 0], halfExtent: [1, 1, 1] };

type AccessorBounds = { readonly min: number[]; readonly max: number[] };

const createBounds = (n: number): AccessorBounds => ({
  min: new Array<number>(n).fill(Infinity),
  max: new Array<number>(n).fill(-Infinity),
});

const computeBounds = (groups: readonly ArrayLike<number>[], count: 2 | 3): AccessorBounds => {
  const b = createBounds(count);
  for (const values of groups) {
    for (let i = 0; i < values.length; i += count) {
      for (let c = 0; c < count; c += 1) {
        b.min[c] = Math.min(b.min[c]!, values[i + c]!);
        b.max[c] = Math.max(b.max[c]!, values[i + c]!);
      }
    }
  }
  return b;
};

const axisBounds = (groups: readonly ArrayLike<number>[], origin: boolean): PositionBounds => {
  const { min, max } = computeBounds(groups, 3);
  if (!Number.isFinite(min[0])) return DEFAULT_BOUNDS;
  const c = (i: number) => (origin ? 0 : (min[i]! + max[i]!) * 0.5);
  const he = (i: number) =>
    Math.max(
      origin ? Math.max(Math.abs(min[i]!), Math.abs(max[i]!)) : (max[i]! - min[i]!) * 0.5,
      MIN_HALF_EXTENT,
    );
  return { center: [c(0), c(1), c(2)], halfExtent: [he(0), he(1), he(2)] };
};

export const computePositionsBounds = (groups: readonly ArrayLike<number>[]): PositionBounds =>
  axisBounds(groups, false);

/** Computes origin-preserving bounds (`center = [0, 0, 0]`) so instanced transforms keep authored origins. */
export const computeOriginPositionsBounds = (
  groups: readonly ArrayLike<number>[],
): PositionBounds => axisBounds(groups, true);

const canonicalAxisBounds = (minV: number, maxV: number, isVertical: boolean) => {
  const c =
    isVertical && Math.max(Math.abs(minV), Math.abs(maxV)) <= 127
      ? 0
      : Math.round((minV + maxV) * 0.5);
  const req = Math.max(Math.abs(minV - c), Math.abs(maxV - c), 1e-4);
  const divs = isVertical
    ? [256, 128, 64, 32, 16, 8, 4, 2, 1]
    : [512, 256, 128, 64, 32, 16, 8, 4, 2, 1, 0.5, 0.25];
  for (const div of divs) {
    const h = 32767 / div;
    if (req <= h - 1e-4) return { c, h };
  }
  return { c, h: req };
};

/** Computes chunk-grid-aligned canonical bounds so shared chunk borders quantize bit-identically. */
export const computeCanonicalWaterBounds = (
  positionGroups: readonly ArrayLike<number>[],
): PositionBounds => {
  const { min, max } = computeBounds(positionGroups, 3);
  if (!Number.isFinite(min[0])) return DEFAULT_BOUNDS;
  const [bx, by, bz] = [
    canonicalAxisBounds(min[0]!, max[0]!, false),
    canonicalAxisBounds(min[1]!, max[1]!, true),
    canonicalAxisBounds(min[2]!, max[2]!, false),
  ];
  return { center: [bx.c, by.c, bz.c], halfExtent: [bx.h, by.h, bz.h] };
};

export const normalizePositionsWithBounds = (
  positions: ArrayLike<number>,
  bounds: PositionBounds,
): number[] => {
  const result = new Array<number>(positions.length);
  const [cx, cy, cz] = bounds.center;
  const [hx, hy, hz] = bounds.halfExtent;
  for (let i = 0; i < positions.length; i += 3) {
    result[i] = (positions[i]! - cx) / hx;
    result[i + 1] = (positions[i + 1]! - cy) / hy;
    result[i + 2] = (positions[i + 2]! - cz) / hz;
  }
  return result;
};

/** Computes child TRS relative to a quantized parent bounds box. */
export const relativeBoundsTransform = (
  child: PositionBounds,
  parent: PositionBounds,
): {
  readonly translation: [number, number, number];
  readonly scale: [number, number, number];
} => {
  const t = (i: number) => (child.center[i]! - parent.center[i]!) / parent.halfExtent[i]!;
  const s = (i: number) => child.halfExtent[i]! / parent.halfExtent[i]!;
  return { translation: [t(0), t(1), t(2)], scale: [s(0), s(1), s(2)] };
};

export const computeUvTransform = (uvs: ArrayLike<number>): UvTransform => {
  const [b, he] = [
    computeBounds([uvs], 2),
    (i: number) => Math.max(b.max[i]! - b.min[i]!, MIN_HALF_EXTENT),
  ];
  return { offset: [b.min[0]!, b.min[1]!], scale: [he(0), he(1)] };
};

export const normalizeUvsWithTransform = (uvs: ArrayLike<number>, tr: UvTransform): number[] => {
  const out = new Array<number>(uvs.length);
  for (let i = 0; i < uvs.length; i += 2) {
    out[i] = (uvs[i]! - tr.offset[0]) / tr.scale[0];
    out[i + 1] = (uvs[i + 1]! - tr.offset[1]) / tr.scale[1];
  }
  return out;
};

export const encodeQuantizedUvs = (
  uvs: ArrayLike<number>,
): { readonly normalizedUvs: ArrayLike<number>; readonly transform?: UvTransform } => {
  if (classifyUvEncoding(uvs).encoding !== 'float') return { normalizedUvs: uvs };
  const transform = computeUvTransform(uvs);
  return { normalizedUvs: normalizeUvsWithTransform(uvs, transform), transform };
};

const PBR_TEX_SLOTS = ['baseColorTexture', 'metallicRoughnessTexture'] as const;
const MAT_TEX_SLOTS = ['normalTexture', 'occlusionTexture', 'emissiveTexture'] as const;

const withUvTransformOnInfo = <
  T extends {
    texCoord?: number;
    extensions?: {
      KHR_texture_transform?: { offset?: [number, number]; scale?: [number, number] };
    };
  },
>(
  info: T | undefined,
  tr: UvTransform,
): T | undefined => {
  if (!info || (info.texCoord !== undefined && info.texCoord !== 0)) return info;
  const prev = info.extensions?.KHR_texture_transform;
  const [sx, sy] = prev?.scale ?? [1, 1];
  const [ox, oy] = prev?.offset ?? [0, 0];
  const offset: [number, number] = [ox + tr.offset[0] * sx, oy + tr.offset[1] * sy];
  const scale: [number, number] = [sx * tr.scale[0], sy * tr.scale[1]];
  return { ...info, extensions: { ...info.extensions, KHR_texture_transform: { offset, scale } } };
};

/** Clones a material with a composed `KHR_texture_transform` on `TEXCOORD_0` maps. */
export const applyUvTransformMaterial = (
  materials: GltfMaterial[],
  matIdx: number | undefined,
  tr: UvTransform | undefined,
  cache?: Map<string, number>,
): number | undefined => {
  if (matIdx === undefined || !tr) return matIdx;
  const key = `${matIdx}:${tr.offset[0]},${tr.offset[1]},${tr.scale[0]},${tr.scale[1]}`;
  const hit = cache?.get(key);
  if (hit !== undefined) return hit;
  const base = materials[matIdx];
  if (!base) return matIdx;
  const pbr = base.pbrMetallicRoughness;
  const pbrNext = { ...pbr };
  for (const k of PBR_TEX_SLOTS) if (pbr[k]) pbrNext[k] = withUvTransformOnInfo(pbr[k], tr);
  const next: GltfMaterial = { ...base, pbrMetallicRoughness: pbrNext };
  for (const k of MAT_TEX_SLOTS) if (base[k]) next[k] = withUvTransformOnInfo(base[k], tr);
  const nextIdx = materials.push(next) - 1;
  cache?.set(key, nextIdx);
  return nextIdx;
};

const writeInterleavedField = (
  view: DataView,
  count: number,
  stride: number,
  f: VertexFieldSpec,
): void => {
  if (f.rigidSkin === 'weights') {
    for (let v = 0; v < count; v += 1) view.setUint8(v * stride + f.offset, 255);
    return;
  }
  const comps = f.rigidSkin === 'joints' ? 1 : ACCESSOR_COMPONENT_COUNTS[f.type];
  writeField(
    view,
    f.values,
    count,
    comps,
    f.componentType,
    f.normalized,
    f.bounds,
    f.offset,
    stride,
    f.valueScale,
  );
};

interface VertexFieldSpec {
  readonly key: keyof GltfVertexAccessors;
  readonly values: ArrayLike<number>;
  readonly type: 'VEC2' | 'VEC3' | 'VEC4';
  readonly componentType: 5120 | 5121 | 5122 | 5123 | 5126;
  readonly normalized: boolean;
  readonly offset: number;
  readonly quantized: boolean;
  readonly bounds?: AccessorBounds;
  readonly rigidSkin?: 'joints' | 'weights';
  readonly valueScale?: number;
}

const pushField = (
  fields: VertexFieldSpec[],
  cursor: number,
  spec: Omit<VertexFieldSpec, 'offset'>,
): number => {
  const offset = align4(cursor);
  fields.push({ ...spec, offset });
  return align4(
    offset + ACCESSOR_COMPONENT_COUNTS[spec.type] * componentByteSize(spec.componentType),
  );
};

const pushUv = (
  fields: VertexFieldSpec[],
  cursor: number,
  key: 'uv' | 'uv1',
  values: ArrayLike<number> | undefined,
  count: number,
  allowQ: boolean,
  uvScale = 1,
  uvEncoding?: UvEncoding,
): number => {
  if (!values) return cursor;
  if (values.length !== count * 2) {
    throw new Error(`glTF vertex ${key === 'uv' ? 'UVs' : 'UV1s'} must match the position count.`);
  }
  const enc = allowQ
    ? values.length === 0
      ? 'normalized'
      : (uvEncoding ?? classifyUvEncoding(values, uvScale).encoding)
    : 'float';
  return pushField(fields, cursor, {
    key,
    values,
    type: 'VEC2',
    componentType: enc !== 'float' ? 5123 : 5126,
    normalized: enc === 'normalized',
    quantized: enc !== 'float',
    ...(uvScale !== 1 ? { valueScale: uvScale } : {}),
  });
};

const hasMaterialTextureTransform = (m: GltfMaterial): boolean =>
  PBR_TEX_SLOTS.some((k) => m.pbrMetallicRoughness[k]?.extensions?.KHR_texture_transform) ||
  MAT_TEX_SLOTS.some((k) => m[k]?.extensions?.KHR_texture_transform);

interface GltfBinaryState {
  bufferViews: GltfBufferView[];
  accessors: GltfAccessor[];
  usesMeshQuantization: boolean;
}

interface GltfVertexAccessors {
  position: number;
  normal: number;
  tangent?: number;
  uv?: number;
  uv1?: number;
  color?: number;
  joints?: number;
  weights?: number;
}

interface GltfDocumentSpec {
  readonly name: string;
  readonly version?: GltfDocument['asset']['version'];
  readonly generator?: string;
  readonly copyright?: string;
  readonly rootNodes?: readonly number[];
  readonly nodes: GltfNode[];
  readonly meshes?: GltfMesh[];
  readonly skins?: GltfSkin[];
  readonly images?: GltfImage[];
  readonly samplers?: GltfSampler[];
  readonly textures?: GltfTexture[];
  readonly materials?: GltfMaterial[];
  readonly animations?: GltfAnimation[];
  readonly usesTextureTransform?: boolean;
  readonly requireTextureTransform?: boolean;
  readonly usesGpuInstancing?: boolean;
  readonly extras?: GltfDocument['extras'];
}

interface AlignedByteChunker {
  readonly byteLength: number;
  append(bytes: Uint8Array): number;
  assemble(): Uint8Array;
}

/** Single authority for 4-byte-aligned glTF binary chunk packing and assembly. */
export const createAlignedChunker = (initial?: Uint8Array): AlignedByteChunker => {
  const chunks: { readonly offset: number; readonly bytes: Uint8Array }[] = [];
  let length = 0;
  if (initial && initial.byteLength > 0) {
    chunks.push({ offset: 0, bytes: initial });
    length = initial.byteLength;
  }
  return {
    get byteLength() {
      return length;
    },
    append(bytes: Uint8Array): number {
      const offset = align4(length);
      if (bytes.byteLength > 0) chunks.push({ offset, bytes });
      length = offset + bytes.byteLength;
      return offset;
    },
    assemble(): Uint8Array {
      const result = new Uint8Array(length);
      for (const chunk of chunks) result.set(chunk.bytes, chunk.offset);
      return result;
    },
  };
};

export class GltfBinaryWriter {
  private readonly chunker: AlignedByteChunker;
  readonly deferVertexCache: boolean;
  /** Faces of this file may repeat their tile, so their bounds are floats in UV units. */
  readonly repeatingBounds: boolean;
  readonly state: GltfBinaryState = {
    bufferViews: [],
    accessors: [],
    usesMeshQuantization: false,
  };

  constructor(
    options?: { readonly deferVertexCache?: boolean; readonly repeatingBounds?: boolean },
    initial?: Uint8Array,
  ) {
    this.deferVertexCache = options?.deferVertexCache ?? false;
    this.repeatingBounds = options?.repeatingBounds ?? false;
    this.chunker = createAlignedChunker(initial);
  }

  /** Seeds a writer from an existing compiled glTF so LODs append directly into one layout plan. */
  static fromCompiled(
    compiled: CompiledGltf,
    options?: { readonly deferVertexCache?: boolean },
  ): GltfBinaryWriter {
    const writer = new GltfBinaryWriter(options, compiled.binary);
    writer.state.bufferViews.push(...(compiled.document.bufferViews ?? []));
    writer.state.accessors.push(...(compiled.document.accessors ?? []));
    writer.state.usesMeshQuantization =
      compiled.document.extensionsUsed?.includes('KHR_mesh_quantization') ?? false;
    return writer;
  }

  get byteLength(): number {
    return this.chunker.byteLength;
  }

  private emitAccessor(
    values: ArrayLike<number>,
    type: GltfAccessor['type'],
    componentType: GltfAccessor['componentType'],
    options?: {
      readonly normalized?: boolean;
      readonly target?: 34962 | 34963;
      readonly includeBounds?: boolean;
    },
  ): number {
    const compCount = ACCESSOR_COMPONENT_COUNTS[type];
    const bytes = new Uint8Array(values.length * componentByteSize(componentType));
    const bounds =
      options?.includeBounds && values.length > 0 ? createBounds(compCount) : undefined;
    writeField(
      new DataView(bytes.buffer),
      values,
      values.length / compCount,
      compCount,
      componentType,
      options?.normalized ?? false,
      bounds,
    );
    return this.addPackedAccessor(bytes, type, componentType, {
      normalized: options?.normalized,
      target: options?.target,
      bounds,
    });
  }

  addPackedAccessor(
    bytes: Uint8Array,
    type: GltfAccessor['type'],
    componentType: GltfAccessor['componentType'],
    options?: {
      readonly normalized?: boolean;
      readonly target?: 34962 | 34963;
      readonly byteStride?: number;
      readonly bounds?: AccessorBounds;
    },
  ): number {
    const stride =
      options?.byteStride ?? ACCESSOR_COMPONENT_COUNTS[type] * componentByteSize(componentType);
    return (
      this.state.accessors.push({
        bufferView: this.addBufferView(bytes, options?.target, options?.byteStride),
        componentType,
        ...(options?.normalized ? { normalized: true } : {}),
        count: bytes.byteLength / stride,
        type,
        ...options?.bounds,
      }) - 1
    );
  }

  addFloatAccessor(
    values: ArrayLike<number>,
    componentCount: 1 | 2 | 3 | 4,
    includeBounds: boolean,
    target?: 34962,
  ): number {
    return this.emitAccessor(values, ACCESSOR_TYPES[componentCount], 5126, {
      includeBounds,
      target,
    });
  }

  addNormalizedShortAccessor(values: ArrayLike<number>, componentCount: 4): number {
    if (values.length % componentCount !== 0 || !allNormalizedSigned(values)) {
      throw new Error('Normalized glTF VEC4 values must be finite and in range.');
    }
    return this.emitAccessor(values, 'VEC4', 5122, { normalized: true });
  }

  addFloatMatrixAccessor(values: ArrayLike<number>): number {
    if (values.length % 16 !== 0 || !allFinite(values)) {
      throw new Error('glTF MAT4 values must be finite 4 × 4 matrices.');
    }
    return this.emitAccessor(values, 'MAT4', 5126);
  }

  addInterleavedVertexAccessors(
    positions: ArrayLike<number>,
    normals: ArrayLike<number>,
    uvs?: ArrayLike<number>,
    joints?: ArrayLike<number>,
    colors?: ArrayLike<number>,
    tangents?: ArrayLike<number>,
    quantizePos = true,
    uv1?: ArrayLike<number>,
    quantizeUv1 = true,
    uvScale = 1,
    uvEncoding?: UvEncoding,
  ): GltfVertexAccessors {
    if (positions.length % 3 !== 0 || normals.length !== positions.length) {
      throw new Error('glTF vertex positions and normals must be VEC3 pairs.');
    }
    const count = positions.length / 3;
    const fields: VertexFieldSpec[] = [];
    const qPos = quantizePos && allNormalizedSigned(positions);
    const qNorm = allNormalizedSigned(normals);
    let cursor = pushField(fields, 0, {
      key: 'position',
      values: positions,
      type: 'VEC3',
      componentType: qPos ? 5122 : 5126,
      normalized: qPos,
      quantized: qPos,
      ...(count > 0 ? { bounds: createBounds(3) } : {}),
    });
    cursor = pushField(fields, cursor, {
      key: 'normal',
      values: normals,
      type: 'VEC3',
      componentType: qNorm ? 5120 : 5126,
      normalized: qNorm,
      quantized: qNorm,
    });
    if (tangents) {
      if (tangents.length !== count * 4)
        throw new Error('glTF vertex tangents must be VEC4 matching position count.');
      const q = allNormalizedSigned(tangents);
      cursor = pushField(fields, cursor, {
        key: 'tangent',
        values: tangents,
        type: 'VEC4',
        componentType: q ? 5120 : 5126,
        normalized: q,
        quantized: q,
      });
    }
    cursor = pushUv(fields, cursor, 'uv', uvs, count, true, uvScale, uvEncoding);
    cursor = pushUv(fields, cursor, 'uv1', uv1, count, quantizeUv1);
    if (colors) {
      if (colors.length !== count * 3 && colors.length !== count * 4)
        throw new Error('glTF vertex COLOR_0 must match VEC3 or VEC4 position count.');
      cursor = pushField(fields, cursor, {
        key: 'color',
        values: colors,
        type: colors.length === count * 4 ? 'VEC4' : 'VEC3',
        componentType: 5121,
        normalized: true,
        quantized: false,
      });
    }
    if (joints) {
      if (
        joints.length !== count ||
        !allMatch(joints, (j) => Number.isSafeInteger(j) && j >= 0 && j <= 65535)
      ) {
        throw new Error('glTF rigid joint indices must match the position count.');
      }
      cursor = pushField(fields, cursor, {
        key: 'joints',
        values: joints,
        type: 'VEC4',
        componentType: hasValueAbove(joints, 255) ? 5123 : 5121,
        normalized: false,
        quantized: false,
        rigidSkin: 'joints',
      });
      cursor = pushField(fields, cursor, {
        key: 'weights',
        values: [],
        type: 'VEC4',
        componentType: 5121,
        normalized: true,
        quantized: false,
        rigidSkin: 'weights',
      });
    }
    const stride = align4(cursor);
    const bytes = new Uint8Array(count * stride);
    const view = new DataView(bytes.buffer);
    const bv = this.addBufferView(bytes, 34962, stride);
    const result = {} as GltfVertexAccessors;
    for (const f of fields) {
      writeInterleavedField(view, count, stride, f);
      if (f.quantized) this.state.usesMeshQuantization = true;
      result[f.key] =
        this.state.accessors.push({
          bufferView: bv,
          byteOffset: f.offset,
          componentType: f.componentType,
          ...(f.normalized ? { normalized: true } : {}),
          count,
          type: f.type,
          ...f.bounds,
        }) - 1;
    }
    return result;
  }

  addIndexAccessor(values: ArrayLike<number>, target: 34963 = 34963): number {
    return this.emitAccessor(values, 'SCALAR', hasValueAbove(values, 65535) ? 5125 : 5123, {
      target,
    });
  }

  addBufferView = (bytes: Uint8Array, target?: 34962 | 34963, byteStride?: number): number =>
    this.state.bufferViews.push({
      buffer: 0,
      byteOffset: this.chunker.append(bytes),
      byteLength: bytes.byteLength,
      ...(byteStride === undefined ? {} : { byteStride }),
      ...(target ? { target } : {}),
    }) - 1;

  toUint8Array(): Uint8Array {
    return this.chunker.assemble();
  }

  /** Assembles one canonical glTF 2.0 document and its aligned BIN buffer from this writer. */
  assembleDocument(spec: GltfDocumentSpec): CompiledGltf {
    const binary = this.toUint8Array();
    const used: GltfExtensionName[] = [];
    const required: GltfExtensionName[] = [];
    if (this.state.usesMeshQuantization) {
      used.push('KHR_mesh_quantization');
      required.push('KHR_mesh_quantization');
    }
    if (spec.usesTextureTransform || spec.materials?.some(hasMaterialTextureTransform)) {
      used.push('KHR_texture_transform');
      if (spec.requireTextureTransform) required.push('KHR_texture_transform');
    }
    if (spec.materials?.some((m) => m.extensions?.KHR_materials_unlit !== undefined)) {
      used.push('KHR_materials_unlit');
    }
    if (
      spec.usesGpuInstancing ||
      spec.nodes.some((n) => n.extensions?.EXT_mesh_gpu_instancing !== undefined)
    ) {
      used.push('EXT_mesh_gpu_instancing');
    }
    return {
      document: {
        asset: {
          version: spec.version ?? '2.0',
          generator: spec.generator ?? 'ashfox engine core',
          ...(spec.copyright ? { copyright: spec.copyright } : {}),
        },
        ...(used.length > 0 ? { extensionsUsed: used } : {}),
        ...(required.length > 0 ? { extensionsRequired: required } : {}),
        scene: 0,
        scenes: [{ name: spec.name, nodes: [...(spec.rootNodes ?? [0])] }],
        nodes: spec.nodes,
        ...(binary.byteLength > 0 && {
          buffers: [{ byteLength: binary.byteLength }],
          bufferViews: this.state.bufferViews,
          accessors: this.state.accessors,
        }),
        ...(spec.meshes?.length && { meshes: spec.meshes }),
        ...(spec.skins?.length && { skins: spec.skins }),
        ...(spec.images?.length && { images: spec.images }),
        ...(spec.samplers?.length && { samplers: spec.samplers }),
        ...(spec.textures?.length && { textures: spec.textures }),
        ...(spec.materials?.length && { materials: spec.materials }),
        ...(spec.animations?.length && { animations: spec.animations }),
        ...(spec.extras && { extras: spec.extras }),
      },
      binary,
    };
  }
}

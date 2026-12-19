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
  if (
    !Number.isSafeInteger(jsonBytes) ||
    jsonBytes < 0 ||
    !Number.isSafeInteger(binaryBytes) ||
    binaryBytes < 0 ||
    total > 0xffffffff
  )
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
): void => {
  const step = componentByteSize(type);
  const rowStride = stride || comps * step;
  const lo = type === 5122 || type === 5120 ? -1 : 0;
  const scale = type === 5123 ? 65535 : type === 5122 ? 32767 : type === 5121 ? 255 : 127;
  for (let v = 0, src = 0; v < count; v += 1) {
    let off = v * rowStride + offset;
    for (let c = 0; c < comps; c += 1, src += 1, off += step) {
      let out = values[src]!;
      if (type === 5126) view.setFloat32(off, out, true);
      else if (type === 5125) view.setUint32(off, out, true);
      else {
        out = norm ? qNorm(out, lo, scale) : Math.round(out);
        if (type === 5123) view.setUint16(off, out, true);
        else if (type === 5122) view.setInt16(off, out, true);
        else if (type === 5121) view.setUint8(off, out);
        else view.setInt8(off, out);
      }
      if (bounds) {
        bounds.min[c] = Math.min(bounds.min[c]!, out);
        bounds.max[c] = Math.max(bounds.max[c]!, out);
      }
    }
  }
};

const allMatch = (values: ArrayLike<number>, pred: (v: number) => boolean): boolean => {
  for (let i = 0; i < values.length; i += 1) if (!pred(values[i]!)) return false;
  return true;
};

const allFinite = (v: ArrayLike<number>): boolean => allMatch(v, Number.isFinite);
const allNormalizedSigned = (v: ArrayLike<number>): boolean =>
  allMatch(v, (x) => Number.isFinite(x) && x >= -1.000001 && x <= 1.000001);
const fitsNormalizedUnsigned = (v: ArrayLike<number>): boolean =>
  allMatch(v, (x) => Number.isFinite(x) && x >= -0.000001 && x <= 1.000001);
const fitsIntegerUnsignedShort = (v: ArrayLike<number>): boolean =>
  allMatch(
    v,
    (x) =>
      Number.isFinite(x) && x >= -1e-5 && x <= 65535 + 1e-5 && Math.abs(x - Math.round(x)) <= 1e-5,
  );
const hasValueAbove = (v: ArrayLike<number>, limit: number): boolean =>
  !allMatch(v, (x) => x <= limit);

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
  const he = (i: number) =>
    origin
      ? Math.max(Math.abs(min[i]!), Math.abs(max[i]!), MIN_HALF_EXTENT)
      : Math.max((max[i]! - min[i]!) * 0.5, MIN_HALF_EXTENT);
  return {
    center: origin
      ? [0, 0, 0]
      : [(min[0]! + max[0]!) * 0.5, (min[1]! + max[1]!) * 0.5, (min[2]! + max[2]!) * 0.5],
    halfExtent: [he(0), he(1), he(2)],
  };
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
} => ({
  translation: [0, 1, 2].map(
    (i) => (child.center[i]! - parent.center[i]!) / parent.halfExtent[i]!,
  ) as [number, number, number],
  scale: [0, 1, 2].map((i) => child.halfExtent[i]! / parent.halfExtent[i]!) as [
    number,
    number,
    number,
  ],
});

export const encodeQuantizedUvs = (
  uvs: ArrayLike<number>,
): { readonly normalizedUvs: ArrayLike<number>; readonly transform?: UvTransform } => {
  if (uvs.length === 0 || fitsNormalizedUnsigned(uvs) || fitsIntegerUnsignedShort(uvs)) {
    return { normalizedUvs: uvs };
  }
  const { min, max } = computeBounds([uvs], 2);
  const [minU, minV] = [min[0]!, min[1]!];
  const [spanU, spanV] = [
    Math.max(max[0]! - minU, MIN_HALF_EXTENT),
    Math.max(max[1]! - minV, MIN_HALF_EXTENT),
  ];
  const normalizedUvs = new Array<number>(uvs.length);
  for (let i = 0; i < uvs.length; i += 2) {
    normalizedUvs[i] = (uvs[i]! - minU) / spanU;
    normalizedUvs[i + 1] = (uvs[i + 1]! - minV) / spanV;
  }
  return { normalizedUvs, transform: { offset: [minU, minV], scale: [spanU, spanV] } };
};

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
  const offset: [number, number] = prev?.offset
    ? [
        prev.offset[0] + tr.offset[0] * (prev.scale?.[0] ?? 1),
        prev.offset[1] + tr.offset[1] * (prev.scale?.[1] ?? 1),
      ]
    : [tr.offset[0], tr.offset[1]];
  const scale: [number, number] = prev?.scale
    ? [prev.scale[0] * tr.scale[0], prev.scale[1] * tr.scale[1]]
    : [tr.scale[0], tr.scale[1]];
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
  const nextIdx =
    materials.push({
      ...base,
      pbrMetallicRoughness: {
        ...pbr,
        ...(pbr.baseColorTexture && {
          baseColorTexture: withUvTransformOnInfo(pbr.baseColorTexture, tr),
        }),
        ...(pbr.metallicRoughnessTexture && {
          metallicRoughnessTexture: withUvTransformOnInfo(pbr.metallicRoughnessTexture, tr),
        }),
      },
      ...(base.normalTexture && { normalTexture: withUvTransformOnInfo(base.normalTexture, tr) }),
      ...(base.occlusionTexture && {
        occlusionTexture: withUvTransformOnInfo(base.occlusionTexture, tr),
      }),
      ...(base.emissiveTexture && {
        emissiveTexture: withUvTransformOnInfo(base.emissiveTexture, tr),
      }),
    }) - 1;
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
): number => {
  if (!values) return cursor;
  if (values.length !== count * 2) {
    throw new Error(`glTF vertex ${key === 'uv' ? 'UVs' : 'UV1s'} must match the position count.`);
  }
  const norm = allowQ && fitsNormalizedUnsigned(values);
  const quant = allowQ && (norm || fitsIntegerUnsignedShort(values));
  return pushField(fields, cursor, {
    key,
    values,
    type: 'VEC2',
    componentType: quant ? 5123 : 5126,
    normalized: norm,
    quantized: quant,
  });
};

const hasMaterialTextureTransform = (m: GltfMaterial): boolean => {
  const pbr = m.pbrMetallicRoughness;
  return Boolean(
    pbr.baseColorTexture?.extensions?.KHR_texture_transform ||
    pbr.metallicRoughnessTexture?.extensions?.KHR_texture_transform ||
    m.normalTexture?.extensions?.KHR_texture_transform ||
    m.occlusionTexture?.extensions?.KHR_texture_transform ||
    m.emissiveTexture?.extensions?.KHR_texture_transform,
  );
};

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
  readonly state: GltfBinaryState = {
    bufferViews: [],
    accessors: [],
    usesMeshQuantization: false,
  };

  constructor(options?: { readonly deferVertexCache?: boolean }, initial?: Uint8Array) {
    this.deferVertexCache = options?.deferVertexCache ?? false;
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
    const step = componentByteSize(componentType);
    const count = values.length / compCount;
    const normalized = options?.normalized ?? false;
    const bytes = new Uint8Array(values.length * step);
    const view = new DataView(bytes.buffer);
    const bounds =
      options?.includeBounds && values.length > 0 ? createBounds(compCount) : undefined;
    writeField(view, values, count, compCount, componentType, normalized, bounds);
    return (
      this.state.accessors.push({
        bufferView: this.addBufferView(bytes, options?.target),
        componentType,
        ...(normalized ? { normalized: true } : {}),
        count,
        type,
        ...bounds,
      }) - 1
    );
  }

  addPackedAccessor(
    bytes: Uint8Array,
    type: GltfAccessor['type'],
    componentType: GltfAccessor['componentType'],
    options?: {
      readonly normalized?: boolean;
      readonly target?: 34962 | 34963;
      readonly byteStride?: number;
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
    cursor = pushUv(fields, cursor, 'uv', uvs, count, true);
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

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

export interface GltfPrimitiveEmitOptions {
  materialByTextureId: ReadonlyMap<string, number>;
  singleSidedMaterialByTextureId: ReadonlyMap<string, number>;
  uvRectByTextureId?: ReadonlyMap<string, MegaAtlasRect>;
  unitScale: number;
  cubeFaceOcclusion?: CubeFaceOcclusion;
}

export interface GltfSceneCompileOptions extends GltfPrimitiveEmitOptions {
  writer: GltfBinaryWriter;
  normalMaterialIndices?: ReadonlySet<number>;
  preservePartNodes?: boolean;
  visibleNodeIds?: ReadonlySet<string>;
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

/** Single authority for normalized UNSIGNED_BYTE encoding of unit scalars (`_SKY_EDGE` `.x`/`.y`). */
export const quantizeUnitByte = (value: number): number =>
  Math.round(Math.max(0, Math.min(1, value)) * 255);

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

const RIGID_WEIGHT_BYTES = Object.freeze([255, 0, 0, 0] as const);

const normalizedByte = (v: number): number => Math.round(Math.max(-1, Math.min(1, v)) * 127);
const normalizedShort = (v: number): number => Math.round(Math.max(-1, Math.min(1, v)) * 32767);
const normalizedUnsignedShort = (v: number): number =>
  Math.round(Math.max(0, Math.min(1, v)) * 65535);

const writeComponent = (
  view: DataView,
  off: number,
  type: GltfAccessor['componentType'],
  norm: boolean,
  v: number,
): void => {
  if (type === 5126) view.setFloat32(off, v, true);
  else if (type === 5125) view.setUint32(off, v, true);
  else if (type === 5123)
    view.setUint16(off, norm ? normalizedUnsignedShort(v) : Math.round(v), true);
  else if (type === 5122) view.setInt16(off, norm ? normalizedShort(v) : Math.round(v), true);
  else if (type === 5121) view.setUint8(off, norm ? quantizeUnitByte(v) : Math.round(v));
  else view.setInt8(off, norm ? normalizedByte(v) : Math.round(v));
};

const allInRange = (values: ArrayLike<number>, min: number, max: number): boolean => {
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i]!;
    if (!Number.isFinite(v) || v < min || v > max) return false;
  }
  return true;
};

const allFinite = (values: ArrayLike<number>): boolean => allInRange(values, -Infinity, Infinity);
const allNormalizedSigned = (values: ArrayLike<number>): boolean =>
  allInRange(values, -1.000001, 1.000001);
const fitsNormalizedUnsigned = (values: ArrayLike<number>): boolean =>
  allInRange(values, -0.000001, 1.000001);

const fitsIntegerUnsignedShort = (values: ArrayLike<number>): boolean => {
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i]!;
    if (!Number.isFinite(v) || v < -1e-5 || v > 65535 + 1e-5 || Math.abs(v - Math.round(v)) > 1e-5)
      return false;
  }
  return true;
};

const hasValueAbove = (values: ArrayLike<number>, limit: number): boolean => {
  for (let i = 0; i < values.length; i += 1) if (values[i]! > limit) return true;
  return false;
};

export interface PositionBounds {
  readonly center: readonly [number, number, number];
  readonly halfExtent: readonly [number, number, number];
}

export interface UvTransform {
  readonly offset: readonly [number, number];
  readonly scale: readonly [number, number];
}

const computeBounds = (
  groups: readonly ArrayLike<number>[],
  componentCount: 1 | 2 | 3 | 4,
  transform?: (v: number) => number,
): { readonly min: number[]; readonly max: number[] } => {
  const min = new Array<number>(componentCount).fill(Infinity);
  const max = new Array<number>(componentCount).fill(-Infinity);
  for (const values of groups) {
    for (let i = 0; i < values.length; i += componentCount) {
      for (let c = 0; c < componentCount; c += 1) {
        const v = transform ? transform(values[i + c]!) : values[i + c]!;
        min[c] = Math.min(min[c]!, v);
        max[c] = Math.max(max[c]!, v);
      }
    }
  }
  return { min, max };
};

export const computePositionsBounds = (
  positionGroups: readonly ArrayLike<number>[],
): PositionBounds => {
  const { min, max } = computeBounds(positionGroups, 3);
  if (!Number.isFinite(min[0])) return { center: [0, 0, 0], halfExtent: [1, 1, 1] };
  return {
    center: [(min[0]! + max[0]!) * 0.5, (min[1]! + max[1]!) * 0.5, (min[2]! + max[2]!) * 0.5],
    halfExtent: [
      Math.max((max[0]! - min[0]!) * 0.5, MIN_HALF_EXTENT),
      Math.max((max[1]! - min[1]!) * 0.5, MIN_HALF_EXTENT),
      Math.max((max[2]! - min[2]!) * 0.5, MIN_HALF_EXTENT),
    ],
  };
};

/** Computes origin-preserving bounds (`center = [0, 0, 0]`) so instanced transforms keep authored origins. */
export const computeOriginPositionsBounds = (
  positionGroups: readonly ArrayLike<number>[],
): PositionBounds => {
  const { min, max } = computeBounds(positionGroups, 3);
  if (!Number.isFinite(min[0])) return { center: [0, 0, 0], halfExtent: [1, 1, 1] };
  return {
    center: [0, 0, 0],
    halfExtent: [
      Math.max(Math.abs(min[0]!), Math.abs(max[0]!), MIN_HALF_EXTENT),
      Math.max(Math.abs(min[1]!), Math.abs(max[1]!), MIN_HALF_EXTENT),
      Math.max(Math.abs(min[2]!), Math.abs(max[2]!), MIN_HALF_EXTENT),
    ],
  };
};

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
  return { c, h: Math.max(req, 1e-4) };
};

/** Computes chunk-grid-aligned canonical bounds so shared chunk borders quantize bit-identically. */
export const computeCanonicalWaterBounds = (
  positionGroups: readonly ArrayLike<number>[],
): PositionBounds => {
  const { min, max } = computeBounds(positionGroups, 3);
  if (!Number.isFinite(min[0])) return { center: [0, 0, 0], halfExtent: [1, 1, 1] };
  const bx = canonicalAxisBounds(min[0]!, max[0]!, false);
  const by = canonicalAxisBounds(min[1]!, max[1]!, true);
  const bz = canonicalAxisBounds(min[2]!, max[2]!, false);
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
  translation: [
    (child.center[0] - parent.center[0]) / parent.halfExtent[0],
    (child.center[1] - parent.center[1]) / parent.halfExtent[1],
    (child.center[2] - parent.center[2]) / parent.halfExtent[2],
  ],
  scale: [
    child.halfExtent[0] / parent.halfExtent[0],
    child.halfExtent[1] / parent.halfExtent[1],
    child.halfExtent[2] / parent.halfExtent[2],
  ],
});

export const encodeQuantizedUvs = (
  uvs: ArrayLike<number>,
): { readonly normalizedUvs: ArrayLike<number>; readonly transform?: UvTransform } => {
  if (uvs.length === 0 || fitsNormalizedUnsigned(uvs) || fitsIntegerUnsignedShort(uvs)) {
    return { normalizedUvs: uvs };
  }
  let [minU, maxU, minV, maxV] = [Infinity, -Infinity, Infinity, -Infinity];
  for (let i = 0; i < uvs.length; i += 2) {
    const [u, v] = [uvs[i]!, uvs[i + 1]!];
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  const spanU = Math.max(maxU - minU, MIN_HALF_EXTENT);
  const spanV = Math.max(maxV - minV, MIN_HALF_EXTENT);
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
  if (!info) return undefined;
  if (info.texCoord !== undefined && info.texCoord !== 0) return info;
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
  const cloned: GltfMaterial = {
    ...base,
    pbrMetallicRoughness: {
      ...pbr,
      ...(pbr.baseColorTexture
        ? { baseColorTexture: withUvTransformOnInfo(pbr.baseColorTexture, tr) }
        : {}),
      ...(pbr.metallicRoughnessTexture
        ? { metallicRoughnessTexture: withUvTransformOnInfo(pbr.metallicRoughnessTexture, tr) }
        : {}),
    },
    ...(base.normalTexture ? { normalTexture: withUvTransformOnInfo(base.normalTexture, tr) } : {}),
    ...(base.occlusionTexture
      ? { occlusionTexture: withUvTransformOnInfo(base.occlusionTexture, tr) }
      : {}),
    ...(base.emissiveTexture
      ? { emissiveTexture: withUvTransformOnInfo(base.emissiveTexture, tr) }
      : {}),
  };
  const nextIdx = materials.push(cloned) - 1;
  cache?.set(key, nextIdx);
  return nextIdx;
};

interface VertexFieldSpec {
  readonly key: keyof GltfVertexAccessors;
  readonly values: ArrayLike<number>;
  readonly type: 'VEC2' | 'VEC3' | 'VEC4';
  readonly components: 2 | 3 | 4;
  readonly componentType: 5120 | 5121 | 5122 | 5123 | 5126;
  readonly normalized: boolean;
  readonly offset: number;
  readonly quantized: boolean;
  readonly includeBounds?: boolean;
  readonly rigidSkin?: 'joints' | 'weights';
}

interface InterleavedInputs {
  readonly positions: ArrayLike<number>;
  readonly normals: ArrayLike<number>;
  readonly uvs?: ArrayLike<number>;
  readonly joints?: ArrayLike<number>;
  readonly colors?: ArrayLike<number>;
  readonly tangents?: ArrayLike<number>;
  readonly quantizePos: boolean;
  readonly uv1?: ArrayLike<number>;
  readonly quantizeUv1: boolean;
}

const validateJointIndices = (joints: ArrayLike<number>, count: number): void => {
  if (joints.length !== count) {
    throw new Error('glTF rigid joint indices must match the position count.');
  }
  for (let i = 0; i < joints.length; i += 1) {
    const j = joints[i]!;
    if (!Number.isSafeInteger(j) || j < 0 || j > 65535) {
      throw new Error('glTF rigid joint indices must match the position count.');
    }
  }
};

const addField = (
  fields: VertexFieldSpec[],
  cursor: number,
  spec: Omit<VertexFieldSpec, 'components' | 'offset'>,
): number => {
  const offset = align4(cursor);
  const components = ACCESSOR_COMPONENT_COUNTS[spec.type];
  fields.push({ ...spec, components, offset });
  return align4(offset + components * componentByteSize(spec.componentType));
};

const addUvField = (
  fields: VertexFieldSpec[],
  cursor: number,
  key: 'uv' | 'uv1',
  values: ArrayLike<number> | undefined,
  count: number,
  allowQuantize: boolean,
): number => {
  if (!values) return cursor;
  if (values.length !== count * 2) {
    throw new Error(`glTF vertex ${key === 'uv' ? 'UVs' : 'UV1s'} must match the position count.`);
  }
  const normalized = allowQuantize && fitsNormalizedUnsigned(values);
  const quantized = allowQuantize && (normalized || fitsIntegerUnsignedShort(values));
  return addField(fields, cursor, {
    key,
    values,
    type: 'VEC2',
    componentType: quantized ? 5123 : 5126,
    normalized,
    quantized,
  });
};

const addSkinFields = (
  fields: VertexFieldSpec[],
  cursor: number,
  joints: ArrayLike<number>,
  count: number,
): number => {
  validateJointIndices(joints, count);
  const componentType: 5121 | 5123 = hasValueAbove(joints, 255) ? 5123 : 5121;
  const weightOffset = cursor + componentByteSize(componentType) * 4;
  fields.push(
    {
      key: 'joints',
      values: joints,
      type: 'VEC4',
      components: 4,
      componentType,
      normalized: false,
      offset: cursor,
      quantized: false,
      rigidSkin: 'joints',
    },
    {
      key: 'weights',
      values: RIGID_WEIGHT_BYTES,
      type: 'VEC4',
      components: 4,
      componentType: 5121,
      normalized: true,
      offset: weightOffset,
      quantized: false,
      rigidSkin: 'weights',
    },
  );
  return weightOffset + 4;
};

const addTangentAndColorFields = (
  fields: VertexFieldSpec[],
  cursor: number,
  inp: InterleavedInputs,
  count: number,
): number => {
  let next = cursor;
  if (inp.tangents) {
    if (inp.tangents.length !== count * 4) {
      throw new Error('glTF vertex tangents must be VEC4 matching position count.');
    }
    const qTan = allNormalizedSigned(inp.tangents);
    next = addField(fields, next, {
      key: 'tangent',
      values: inp.tangents,
      type: 'VEC4',
      componentType: qTan ? 5120 : 5126,
      normalized: qTan,
      quantized: qTan,
    });
  }
  next = addUvField(fields, next, 'uv', inp.uvs, count, true);
  next = addUvField(fields, next, 'uv1', inp.uv1, count, inp.quantizeUv1);
  if (inp.colors) {
    if (inp.colors.length !== count * 3 && inp.colors.length !== count * 4) {
      throw new Error('glTF vertex COLOR_0 must match VEC3 or VEC4 position count.');
    }
    next = addField(fields, next, {
      key: 'color',
      values: inp.colors,
      type: inp.colors.length === count * 4 ? 'VEC4' : 'VEC3',
      componentType: 5121,
      normalized: true,
      quantized: false,
    });
  }
  return next;
};

const planInterleavedLayout = (
  inp: InterleavedInputs,
): {
  readonly count: number;
  readonly fields: readonly VertexFieldSpec[];
  readonly stride: number;
} => {
  if (inp.positions.length % 3 !== 0 || inp.normals.length !== inp.positions.length) {
    throw new Error('glTF vertex positions and normals must be VEC3 pairs.');
  }
  const count = inp.positions.length / 3;
  const fields: VertexFieldSpec[] = [];
  const qPos = inp.quantizePos && allNormalizedSigned(inp.positions);
  const qNorm = allNormalizedSigned(inp.normals);
  let cursor = addField(fields, 0, {
    key: 'position',
    values: inp.positions,
    type: 'VEC3',
    componentType: qPos ? 5122 : 5126,
    normalized: qPos,
    quantized: qPos,
    includeBounds: true,
  });
  cursor = addField(fields, cursor, {
    key: 'normal',
    values: inp.normals,
    type: 'VEC3',
    componentType: qNorm ? 5120 : 5126,
    normalized: qNorm,
    quantized: qNorm,
  });
  cursor = addTangentAndColorFields(fields, cursor, inp, count);
  if (inp.joints) cursor = addSkinFields(fields, cursor, inp.joints, count);
  return { count, fields, stride: align4(cursor) };
};

const writeVertexField = (
  view: DataView,
  base: number,
  v: number,
  field: VertexFieldSpec,
): void => {
  const step = componentByteSize(field.componentType);
  if (field.rigidSkin === 'joints') {
    for (let c = 0; c < 4; c += 1) {
      writeComponent(
        view,
        base + field.offset + c * step,
        field.componentType,
        false,
        c === 0 ? field.values[v]! : 0,
      );
    }
    return;
  }
  if (field.rigidSkin === 'weights') {
    for (let c = 0; c < 4; c += 1) view.setUint8(base + field.offset + c, RIGID_WEIGHT_BYTES[c]!);
    return;
  }
  const srcBase = v * field.components;
  for (let c = 0; c < field.components; c += 1) {
    writeComponent(
      view,
      base + field.offset + c * step,
      field.componentType,
      field.normalized,
      field.values[srcBase + c]!,
    );
  }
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

const collectDocumentExtensions = (
  usesMeshQuantization: boolean,
  spec: GltfDocumentSpec,
): Pick<GltfDocument, 'extensionsUsed' | 'extensionsRequired'> => {
  const used: GltfExtensionName[] = [];
  const required: GltfExtensionName[] = [];
  if (usesMeshQuantization) {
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
    ...(used.length > 0 ? { extensionsUsed: used } : {}),
    ...(required.length > 0 ? { extensionsRequired: required } : {}),
  };
};

export interface AlignedByteChunker {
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
    const normalized = options?.normalized ?? false;
    const bytes = new Uint8Array(values.length * step);
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < values.length; i += 1) {
      writeComponent(view, i * step, componentType, normalized, values[i]!);
    }
    return this.addAccessor({
      bufferView: this.append(bytes, options?.target),
      componentType,
      ...(normalized ? { normalized: true } : {}),
      count: values.length / compCount,
      type,
      ...(options?.includeBounds ? this.bounds(values, compCount as 1 | 2 | 3 | 4) : {}),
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
    },
  ): number {
    const stride =
      options?.byteStride ?? ACCESSOR_COMPONENT_COUNTS[type] * componentByteSize(componentType);
    return this.addAccessor({
      bufferView: this.append(bytes, options?.target, options?.byteStride),
      componentType,
      ...(options?.normalized ? { normalized: true } : {}),
      count: bytes.byteLength / stride,
      type,
    });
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
    const { count, fields, stride } = planInterleavedLayout({
      positions,
      normals,
      uvs,
      joints,
      colors,
      tangents,
      quantizePos,
      uv1,
      quantizeUv1,
    });
    const bytes = new Uint8Array(count * stride);
    const view = new DataView(bytes.buffer);
    for (let v = 0; v < count; v += 1) {
      const base = v * stride;
      for (const field of fields) writeVertexField(view, base, v, field);
    }
    if (fields.some((f) => f.quantized)) this.state.usesMeshQuantization = true;
    const bv = this.append(bytes, 34962, stride);
    const result = {} as GltfVertexAccessors;
    for (const field of fields) {
      const transform = field.includeBounds && field.quantized ? normalizedShort : undefined;
      result[field.key] = this.addAccessor({
        bufferView: bv,
        byteOffset: field.offset,
        componentType: field.componentType,
        ...(field.normalized ? { normalized: true } : {}),
        count,
        type: field.type,
        ...(field.includeBounds ? this.bounds(field.values, field.components, transform) : {}),
      });
    }
    return result;
  }

  addIndexAccessor(values: ArrayLike<number>, target: 34963 = 34963): number {
    return this.emitAccessor(values, 'SCALAR', hasValueAbove(values, 65535) ? 5125 : 5123, {
      target,
    });
  }

  addBufferView = (bytes: Uint8Array, target?: 34962 | 34963, byteStride?: number): number =>
    this.append(bytes, target, byteStride);

  toUint8Array(): Uint8Array {
    return this.chunker.assemble();
  }

  /** Assembles one canonical glTF 2.0 document and its aligned BIN buffer from this writer. */
  assembleDocument(spec: GltfDocumentSpec): CompiledGltf {
    const binary = this.toUint8Array();
    const document: GltfDocument = {
      asset: {
        version: spec.version ?? '2.0',
        generator: spec.generator ?? 'ashfox engine core',
        ...(spec.copyright ? { copyright: spec.copyright } : {}),
      },
      ...collectDocumentExtensions(this.state.usesMeshQuantization, spec),
      scene: 0,
      scenes: [{ name: spec.name, nodes: [...(spec.rootNodes ?? [0])] }],
      nodes: spec.nodes,
      ...(binary.byteLength > 0
        ? {
            buffers: [{ byteLength: binary.byteLength }],
            bufferViews: this.state.bufferViews,
            accessors: this.state.accessors,
          }
        : {}),
      ...(spec.meshes?.length ? { meshes: spec.meshes } : {}),
      ...(spec.skins?.length ? { skins: spec.skins } : {}),
      ...(spec.images?.length ? { images: spec.images } : {}),
      ...(spec.samplers?.length ? { samplers: spec.samplers } : {}),
      ...(spec.textures?.length ? { textures: spec.textures } : {}),
      ...(spec.materials?.length ? { materials: spec.materials } : {}),
      ...(spec.animations?.length ? { animations: spec.animations } : {}),
      ...(spec.extras ? { extras: spec.extras } : {}),
    };
    return { document, binary };
  }

  private addAccessor(accessor: GltfAccessor): number {
    return this.state.accessors.push(accessor) - 1;
  }

  private bounds(
    values: ArrayLike<number>,
    componentCount: 1 | 2 | 3 | 4,
    transform?: (v: number) => number,
  ): Pick<GltfAccessor, 'min' | 'max'> {
    return values.length === 0 ? {} : computeBounds([values], componentCount, transform);
  }

  private append(bytes: Uint8Array, target?: 34962 | 34963, byteStride?: number): number {
    const byteOffset = this.chunker.append(bytes);
    return (
      this.state.bufferViews.push({
        buffer: 0,
        byteOffset,
        byteLength: bytes.byteLength,
        ...(byteStride === undefined ? {} : { byteStride }),
        ...(target ? { target } : {}),
      }) - 1
    );
  }
}

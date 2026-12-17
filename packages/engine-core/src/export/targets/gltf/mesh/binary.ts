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

const alignTo = (value: number, alignment: number): number =>
  Math.ceil(value / alignment) * alignment;

/** Single authority for normalized UNSIGNED_BYTE encoding of unit scalars (`_SKY_EDGE` `.x`/`.y`). */
export const quantizeUnitByte = (value: number): number =>
  Math.round(Math.max(0, Math.min(1, value)) * 255);

const RIGID_WEIGHT_BYTES = Object.freeze([255, 0, 0, 0] as const);

const normalizedByte = (v: number): number => Math.round(Math.max(-1, Math.min(1, v)) * 127);
const normalizedShort = (v: number): number => Math.round(Math.max(-1, Math.min(1, v)) * 32767);
const normalizedUnsignedShort = (v: number): number =>
  Math.round(Math.max(0, Math.min(1, v)) * 65535);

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

const mapNormalizedShort = (values: ArrayLike<number>): Int16Array => {
  const out = new Int16Array(values.length);
  for (let i = 0; i < values.length; i += 1) out[i] = normalizedShort(values[i]!);
  return out;
};

export interface PositionBounds {
  readonly center: readonly [number, number, number];
  readonly halfExtent: readonly [number, number, number];
}

export interface UvTransform {
  readonly offset: readonly [number, number];
  readonly scale: readonly [number, number];
}

const minMax3 = (groups: readonly ArrayLike<number>[]) => {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const positions of groups) {
    for (let i = 0; i < positions.length; i += 3) {
      for (let a = 0; a < 3; a += 1) {
        const v = positions[i + a]!;
        if (v < min[a]!) min[a] = v;
        if (v > max[a]!) max[a] = v;
      }
    }
  }
  return { min, max };
};

export const computePositionsBounds = (
  positionGroups: readonly ArrayLike<number>[],
): PositionBounds => {
  const { min, max } = minMax3(positionGroups);
  if (!Number.isFinite(min[0])) return { center: [0, 0, 0], halfExtent: [1, 1, 1] };
  return {
    center: [(min[0] + max[0]) * 0.5, (min[1] + max[1]) * 0.5, (min[2] + max[2]) * 0.5],
    halfExtent: [
      Math.max((max[0] - min[0]) * 0.5, MIN_HALF_EXTENT),
      Math.max((max[1] - min[1]) * 0.5, MIN_HALF_EXTENT),
      Math.max((max[2] - min[2]) * 0.5, MIN_HALF_EXTENT),
    ],
  };
};

/** Computes origin-preserving bounds (`center = [0, 0, 0]`) so instanced transforms keep authored origins. */
export const computeOriginPositionsBounds = (
  positionGroups: readonly ArrayLike<number>[],
): PositionBounds => {
  const { min, max } = minMax3(positionGroups);
  if (!Number.isFinite(min[0])) return { center: [0, 0, 0], halfExtent: [1, 1, 1] };
  return {
    center: [0, 0, 0],
    halfExtent: [
      Math.max(Math.abs(min[0]), Math.abs(max[0]), MIN_HALF_EXTENT),
      Math.max(Math.abs(min[1]), Math.abs(max[1]), MIN_HALF_EXTENT),
      Math.max(Math.abs(min[2]), Math.abs(max[2]), MIN_HALF_EXTENT),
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
  const { min, max } = minMax3(positionGroups);
  if (!Number.isFinite(min[0])) return { center: [0, 0, 0], halfExtent: [1, 1, 1] };
  const bx = canonicalAxisBounds(min[0], max[0], false);
  const by = canonicalAxisBounds(min[1], max[1], true);
  const bz = canonicalAxisBounds(min[2], max[2], false);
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

interface VertexLayout {
  positionOffset: number;
  normalOffset: number;
  tangentOffset?: number;
  uvOffset?: number;
  uv1Offset?: number;
  colorOffset?: number;
  colorComponentCount: 3 | 4;
  jointOffset?: number;
  weightOffset?: number;
  stride: number;
  quantizedPosition: boolean;
  quantizedNormal: boolean;
  quantizedTangent: boolean;
  quantizedUv: boolean;
  uvNormalized: boolean;
  quantizedUv1: boolean;
  uv1Normalized: boolean;
  jointComponentType: 5121 | 5123;
}

const optionalOffset = (present: boolean, prevEnd: number, size: number) =>
  present
    ? { offset: align4(prevEnd), end: align4(prevEnd) + size }
    : { offset: undefined, end: prevEnd };

const quantizeUvFlags = (uv: ArrayLike<number> | undefined, allowQuantize: boolean) => {
  const normalized = allowQuantize && uv !== undefined && fitsNormalizedUnsigned(uv);
  const quantized =
    allowQuantize && uv !== undefined && (normalized || fitsIntegerUnsignedShort(uv));
  return { quantized, normalized };
};

const computeVertexLayout = (
  positions: ArrayLike<number>,
  normals: ArrayLike<number>,
  uvs: ArrayLike<number> | undefined,
  joints: ArrayLike<number> | undefined,
  colors: ArrayLike<number> | undefined,
  tangents: ArrayLike<number> | undefined,
  quantizePos: boolean,
  uv1: ArrayLike<number> | undefined,
  quantizeUv1: boolean,
): VertexLayout => {
  const quantizedPosition = quantizePos && allNormalizedSigned(positions);
  const quantizedNormal = allNormalizedSigned(normals);
  const quantizedTangent = tangents !== undefined && allNormalizedSigned(tangents);
  const uvFlags = quantizeUvFlags(uvs, true);
  const uv1Flags = quantizeUvFlags(uv1, quantizeUv1);
  const normalOffset = align4(quantizedPosition ? 6 : 12);
  const tangentSlot = optionalOffset(
    tangents !== undefined,
    normalOffset + (quantizedNormal ? 4 : 12),
    quantizedTangent ? 4 : 16,
  );
  const uvSlot = optionalOffset(uvs !== undefined, tangentSlot.end, uvFlags.quantized ? 4 : 8);
  const uv1Slot = optionalOffset(uv1 !== undefined, uvSlot.end, uv1Flags.quantized ? 4 : 8);
  const colorSlot = optionalOffset(colors !== undefined, uv1Slot.end, 4);
  const jointComponentType: 5121 | 5123 = joints && hasValueAbove(joints, 255) ? 5123 : 5121;
  const jointSize = jointComponentType === 5123 ? 2 : 1;
  const jointOffset = joints ? alignTo(colorSlot.end, jointSize) : undefined;
  const weightOffset = jointOffset !== undefined ? jointOffset + jointSize * 4 : undefined;
  return {
    positionOffset: 0,
    normalOffset,
    tangentOffset: tangentSlot.offset,
    uvOffset: uvSlot.offset,
    uv1Offset: uv1Slot.offset,
    colorOffset: colorSlot.offset,
    colorComponentCount: colors?.length === (positions.length / 3) * 4 ? 4 : 3,
    jointOffset,
    weightOffset,
    stride: align4(weightOffset !== undefined ? weightOffset + 4 : colorSlot.end),
    quantizedPosition,
    quantizedNormal,
    quantizedTangent,
    quantizedUv: uvFlags.quantized,
    uvNormalized: uvFlags.normalized,
    quantizedUv1: uv1Flags.quantized,
    uv1Normalized: uv1Flags.normalized,
    jointComponentType,
  };
};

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

const assertValidInterleavedInputs = (
  positions: ArrayLike<number>,
  normals: ArrayLike<number>,
  uvs: ArrayLike<number> | undefined,
  joints: ArrayLike<number> | undefined,
  colors: ArrayLike<number> | undefined,
  tangents: ArrayLike<number> | undefined,
  uv1: ArrayLike<number> | undefined,
): number => {
  if (positions.length % 3 !== 0 || normals.length !== positions.length) {
    throw new Error('glTF vertex positions and normals must be VEC3 pairs.');
  }
  const count = positions.length / 3;
  if (tangents && tangents.length !== count * 4) {
    throw new Error('glTF vertex tangents must be VEC4 matching position count.');
  }
  if (uvs && uvs.length !== count * 2)
    throw new Error('glTF vertex UVs must match the position count.');
  if (uv1 && uv1.length !== count * 2)
    throw new Error('glTF vertex UV1s must match the position count.');
  if (colors && colors.length !== count * 3 && colors.length !== count * 4) {
    throw new Error('glTF vertex COLOR_0 must match VEC3 or VEC4 position count.');
  }
  if (joints) validateJointIndices(joints, count);
  return count;
};

const writePosNorm = (
  view: DataView,
  base: number,
  v: number,
  layout: VertexLayout,
  positions: ArrayLike<number>,
  normals: ArrayLike<number>,
): void => {
  const [pStep, nStep] = [layout.quantizedPosition ? 2 : 4, layout.quantizedNormal ? 1 : 4];
  for (let c = 0; c < 3; c += 1) {
    const p = positions[v * 3 + c]!;
    if (layout.quantizedPosition) view.setInt16(base + c * pStep, normalizedShort(p), true);
    else view.setFloat32(base + c * pStep, p, true);
    const n = normals[v * 3 + c]!;
    if (layout.quantizedNormal)
      view.setInt8(base + layout.normalOffset + c * nStep, normalizedByte(n));
    else view.setFloat32(base + layout.normalOffset + c * nStep, n, true);
  }
};

const writeTangent = (
  view: DataView,
  base: number,
  v: number,
  tangents: ArrayLike<number>,
  off: number,
  quantized: boolean,
): void => {
  const step = quantized ? 1 : 4;
  for (let c = 0; c < 4; c += 1) {
    const t = tangents[v * 4 + c]!;
    if (quantized) view.setInt8(base + off + c * step, normalizedByte(t));
    else view.setFloat32(base + off + c * step, t, true);
  }
};

const writeUvPair = (
  view: DataView,
  base: number,
  v: number,
  uvs: ArrayLike<number>,
  off: number,
  quantized: boolean,
  normalized: boolean,
): void => {
  const step = quantized ? 2 : 4;
  for (let c = 0; c < 2; c += 1) {
    const val = uvs[v * 2 + c]!;
    if (quantized)
      view.setUint16(
        base + off + c * step,
        normalized ? normalizedUnsignedShort(val) : Math.round(val),
        true,
      );
    else view.setFloat32(base + off + c * step, val, true);
  }
};

const writeSkin = (
  view: DataView,
  base: number,
  jointIdx: number,
  jointOff: number,
  weightOff: number,
  componentType: 5121 | 5123,
): void => {
  for (let c = 0; c < 4; c += 1) {
    const j = c === 0 ? jointIdx : 0;
    if (componentType === 5123) view.setUint16(base + jointOff + c * 2, j, true);
    else view.setUint8(base + jointOff + c, j);
    view.setUint8(base + weightOff + c, RIGID_WEIGHT_BYTES[c]!);
  }
};

const writeInterleavedVertex = (
  view: DataView,
  base: number,
  v: number,
  layout: VertexLayout,
  positions: ArrayLike<number>,
  normals: ArrayLike<number>,
  uvs: ArrayLike<number> | undefined,
  joints: ArrayLike<number> | undefined,
  colors: ArrayLike<number> | undefined,
  tangents: ArrayLike<number> | undefined,
  uv1: ArrayLike<number> | undefined,
): void => {
  writePosNorm(view, base, v, layout, positions, normals);
  if (tangents && layout.tangentOffset !== undefined) {
    writeTangent(view, base, v, tangents, layout.tangentOffset, layout.quantizedTangent);
  }
  if (uvs && layout.uvOffset !== undefined) {
    writeUvPair(view, base, v, uvs, layout.uvOffset, layout.quantizedUv, layout.uvNormalized);
  }
  if (uv1 && layout.uv1Offset !== undefined) {
    writeUvPair(view, base, v, uv1, layout.uv1Offset, layout.quantizedUv1, layout.uv1Normalized);
  }
  if (colors && layout.colorOffset !== undefined) {
    const n = layout.colorComponentCount;
    for (let c = 0; c < n; c += 1) {
      view.setUint8(base + layout.colorOffset + c, quantizeUnitByte(colors[v * n + c]!));
    }
  }
  if (joints && layout.jointOffset !== undefined && layout.weightOffset !== undefined) {
    writeSkin(
      view,
      base,
      joints[v]!,
      layout.jointOffset,
      layout.weightOffset,
      layout.jointComponentType,
    );
  }
};

const optionalComponentProps = (q: boolean, t: 5120 | 5123, n = true) =>
  q
    ? n
      ? ({ componentType: t, normalized: true } as const)
      : ({ componentType: t } as const)
    : ({ componentType: 5126 } as const);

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

export class GltfBinaryWriter {
  private readonly chunks: { readonly offset: number; readonly bytes: Uint8Array }[] = [];
  private totalLength = 0;
  readonly deferVertexCache: boolean;
  readonly state: GltfBinaryState = {
    bufferViews: [],
    accessors: [],
    usesMeshQuantization: false,
  };

  constructor(options?: { readonly deferVertexCache?: boolean }) {
    this.deferVertexCache = options?.deferVertexCache ?? false;
  }

  /** Seeds a writer from an existing compiled glTF so LODs append directly into one layout plan. */
  static fromCompiled(
    compiled: CompiledGltf,
    options?: { readonly deferVertexCache?: boolean },
  ): GltfBinaryWriter {
    const writer = new GltfBinaryWriter(options);
    if (compiled.binary.byteLength > 0) {
      writer.chunks.push({ offset: 0, bytes: compiled.binary });
      writer.totalLength = compiled.binary.byteLength;
    }
    writer.state.bufferViews.push(...(compiled.document.bufferViews ?? []));
    writer.state.accessors.push(...(compiled.document.accessors ?? []));
    writer.state.usesMeshQuantization =
      compiled.document.extensionsUsed?.includes('KHR_mesh_quantization') ?? false;
    return writer;
  }

  get byteLength(): number {
    return this.totalLength;
  }

  addFloatAccessor(
    values: ArrayLike<number>,
    componentCount: 1 | 2 | 3 | 4,
    includeBounds: boolean,
    target?: 34962,
  ): number {
    const bytes = new Uint8Array(values.length * 4);
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < values.length; i += 1) view.setFloat32(i * 4, values[i]!, true);
    const bufferView = this.append(bytes, target);
    return this.addAccessor({
      bufferView,
      componentType: 5126,
      count: values.length / componentCount,
      type: ({ 1: 'SCALAR', 2: 'VEC2', 3: 'VEC3', 4: 'VEC4' } as const)[componentCount],
      ...(includeBounds ? this.bounds(values, componentCount) : {}),
    });
  }

  addNormalizedShortAccessor(values: ArrayLike<number>, componentCount: 4): number {
    if (values.length % componentCount !== 0 || !allNormalizedSigned(values)) {
      throw new Error('Normalized glTF VEC4 values must be finite and in range.');
    }
    const bytes = new Uint8Array(values.length * 2);
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < values.length; i += 1)
      view.setInt16(i * 2, normalizedShort(values[i]!), true);
    return this.addAccessor({
      bufferView: this.append(bytes),
      componentType: 5122,
      normalized: true,
      count: values.length / componentCount,
      type: 'VEC4',
    });
  }

  addNormalizedShortVec3Accessor(values: ArrayLike<number>, target: 34962 = 34962): number {
    if (values.length % 3 !== 0 || !allNormalizedSigned(values)) {
      throw new Error('Normalized glTF VEC3 values must be finite and in [-1, 1].');
    }
    const encoded = mapNormalizedShort(values);
    const count = values.length / 3;
    // glTF 2.0 KHR_mesh_quantization requires VEC3 SHORT vertex attributes to be 4-byte aligned (stride 8).
    const padded = new Int16Array(count * 4);
    for (let i = 0; i < count; i += 1) {
      padded[i * 4] = encoded[i * 3]!;
      padded[i * 4 + 1] = encoded[i * 3 + 1]!;
      padded[i * 4 + 2] = encoded[i * 3 + 2]!;
    }
    this.state.usesMeshQuantization = true;
    const bufferView = this.append(
      new Uint8Array(padded.buffer, padded.byteOffset, padded.byteLength),
      target,
      8,
    );
    return this.addAccessor({
      bufferView,
      componentType: 5122,
      normalized: true,
      count,
      type: 'VEC3',
      ...this.bounds(encoded, 3),
    });
  }

  addNormalizedVec2Accessor(values: ArrayLike<number>, target: 34962 = 34962): number {
    if (values.length % 2 !== 0) {
      throw new Error('Normalized glTF VEC2 values must have even length.');
    }
    const unsigned = fitsNormalizedUnsigned(values);
    const signed = !unsigned && allNormalizedSigned(values);
    if (!unsigned && !signed) return this.addFloatAccessor(values, 2, false, target);
    this.state.usesMeshQuantization = true;
    const bytes = new Uint8Array(values.length * 2);
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < values.length; i += 1) {
      if (unsigned) view.setUint16(i * 2, normalizedUnsignedShort(values[i]!), true);
      else view.setInt16(i * 2, normalizedShort(values[i]!), true);
    }
    return this.addAccessor({
      bufferView: this.append(bytes, target),
      componentType: unsigned ? 5123 : 5122,
      normalized: true,
      count: values.length / 2,
      type: 'VEC2',
    });
  }

  addFloatMatrixAccessor(values: ArrayLike<number>): number {
    if (values.length % 16 !== 0 || !allFinite(values)) {
      throw new Error('glTF MAT4 values must be finite 4 × 4 matrices.');
    }
    const bytes = new Uint8Array(values.length * 4);
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < values.length; i += 1) view.setFloat32(i * 4, values[i]!, true);
    return this.addAccessor({
      bufferView: this.append(bytes),
      componentType: 5126,
      count: values.length / 16,
      type: 'MAT4',
    });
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
    const count = assertValidInterleavedInputs(
      positions,
      normals,
      uvs,
      joints,
      colors,
      tangents,
      uv1,
    );
    const layout = computeVertexLayout(
      positions,
      normals,
      uvs,
      joints,
      colors,
      tangents,
      quantizePos,
      uv1,
      quantizeUv1,
    );
    const bytes = new Uint8Array(count * layout.stride);
    const view = new DataView(bytes.buffer);
    for (let v = 0; v < count; v += 1) {
      writeInterleavedVertex(
        view,
        v * layout.stride,
        v,
        layout,
        positions,
        normals,
        uvs,
        joints,
        colors,
        tangents,
        uv1,
      );
    }
    this.state.usesMeshQuantization ||=
      layout.quantizedPosition ||
      layout.quantizedNormal ||
      layout.quantizedTangent ||
      layout.quantizedUv ||
      layout.quantizedUv1;
    const bv = this.append(bytes, 34962, layout.stride);
    const encPos = layout.quantizedPosition ? mapNormalizedShort(positions) : positions;
    const result: GltfVertexAccessors = {
      position: this.addAccessor({
        bufferView: bv,
        byteOffset: layout.positionOffset,
        componentType: layout.quantizedPosition ? 5122 : 5126,
        ...(layout.quantizedPosition ? { normalized: true } : {}),
        count,
        type: 'VEC3',
        ...this.bounds(encPos, 3),
      }),
      normal: this.addAccessor({
        bufferView: bv,
        byteOffset: layout.normalOffset,
        componentType: layout.quantizedNormal ? 5120 : 5126,
        ...(layout.quantizedNormal ? { normalized: true } : {}),
        count,
        type: 'VEC3',
      }),
    };
    this.appendOptionalAttrs(result, bv, count, layout, !!uvs, !!uv1, !!colors, !!tangents);
    if (joints && layout.jointOffset !== undefined && layout.weightOffset !== undefined) {
      result.joints = this.addAccessor({
        bufferView: bv,
        byteOffset: layout.jointOffset,
        componentType: layout.jointComponentType,
        count,
        type: 'VEC4',
      });
      result.weights = this.addAccessor({
        bufferView: bv,
        byteOffset: layout.weightOffset,
        componentType: 5121,
        normalized: true,
        count,
        type: 'VEC4',
      });
    }
    return result;
  }

  private appendOptionalAttrs(
    result: GltfVertexAccessors,
    bv: number,
    count: number,
    layout: VertexLayout,
    hasUvs: boolean,
    hasUv1: boolean,
    hasColors: boolean,
    hasTangents: boolean,
  ): void {
    if (hasTangents && layout.tangentOffset !== undefined) {
      result.tangent = this.addAccessor({
        bufferView: bv,
        byteOffset: layout.tangentOffset,
        ...optionalComponentProps(layout.quantizedTangent, 5120),
        count,
        type: 'VEC4',
      });
    }
    if (hasUvs && layout.uvOffset !== undefined) {
      result.uv = this.addAccessor({
        bufferView: bv,
        byteOffset: layout.uvOffset,
        ...optionalComponentProps(layout.quantizedUv, 5123, layout.uvNormalized),
        count,
        type: 'VEC2',
      });
    }
    if (hasUv1 && layout.uv1Offset !== undefined) {
      result.uv1 = this.addAccessor({
        bufferView: bv,
        byteOffset: layout.uv1Offset,
        ...optionalComponentProps(layout.quantizedUv1, 5123, layout.uv1Normalized),
        count,
        type: 'VEC2',
      });
    }
    if (hasColors && layout.colorOffset !== undefined) {
      result.color = this.addAccessor({
        bufferView: bv,
        byteOffset: layout.colorOffset,
        componentType: 5121,
        normalized: true,
        count,
        type: layout.colorComponentCount === 4 ? 'VEC4' : 'VEC3',
      });
    }
  }

  addIndexAccessor(values: ArrayLike<number>, target: 34963 = 34963): number {
    const useUint32 = hasValueAbove(values, 65535);
    const bytes = new Uint8Array(values.length * (useUint32 ? 4 : 2));
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < values.length; i += 1) {
      if (useUint32) view.setUint32(i * 4, values[i]!, true);
      else view.setUint16(i * 2, values[i]!, true);
    }
    return this.addAccessor({
      bufferView: this.append(bytes, target),
      componentType: useUint32 ? 5125 : 5123,
      count: values.length,
      type: 'SCALAR',
    });
  }

  addBufferView = (bytes: Uint8Array, target?: 34962 | 34963, byteStride?: number): number =>
    this.append(bytes, target, byteStride);

  toUint8Array(): Uint8Array {
    const result = new Uint8Array(this.totalLength);
    for (const chunk of this.chunks) result.set(chunk.bytes, chunk.offset);
    return result;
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
  ): Pick<GltfAccessor, 'min' | 'max'> {
    if (values.length === 0) return {};
    const min = new Array<number>(componentCount).fill(Infinity);
    const max = new Array<number>(componentCount).fill(-Infinity);
    for (let i = 0; i < values.length; i += componentCount) {
      for (let c = 0; c < componentCount; c += 1) {
        const v = values[i + c]!;
        if (v < min[c]!) min[c] = v;
        if (v > max[c]!) max[c] = v;
      }
    }
    return { min, max };
  }

  private append(bytes: Uint8Array, target?: 34962 | 34963, byteStride?: number): number {
    const byteOffset = align4(this.totalLength);
    if (bytes.byteLength > 0) this.chunks.push({ offset: byteOffset, bytes });
    this.totalLength = byteOffset + bytes.byteLength;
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

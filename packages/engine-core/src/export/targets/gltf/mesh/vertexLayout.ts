import { align4 } from '@ashfox/internal-contracts';

const MIN_HALF_EXTENT = 1e-6;

const alignTo = (value: number, alignment: number): number =>
  Math.ceil(value / alignment) * alignment;

export const allFinite = (values: ArrayLike<number>): boolean => {
  for (let i = 0; i < values.length; i += 1) {
    if (!Number.isFinite(values[i]!)) return false;
  }
  return true;
};

export const allNormalizedSigned = (values: ArrayLike<number>): boolean => {
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i]!;
    if (!Number.isFinite(value) || Math.abs(value) > 1.000001) return false;
  }
  return true;
};

export const mapNormalizedShort = (
  values: ArrayLike<number>,
  quantizeShort: (value: number) => number,
): Int16Array => {
  const out = new Int16Array(values.length);
  for (let i = 0; i < values.length; i += 1) out[i] = quantizeShort(values[i]!);
  return out;
};

export const hasUint32Index = (values: ArrayLike<number>): boolean => {
  for (let i = 0; i < values.length; i += 1) {
    if (values[i]! > 65535) return true;
  }
  return false;
};

/**
 * Quantizes a 4-weight skin tuple to normalized UNSIGNED_BYTE values whose sum is exactly
 * 255 (largest remainder; ties resolve to the lower slot). Negative or non-finite weights
 * count as 0; an all-zero tuple binds fully to the first slot.
 */
export const quantizeWeightBytes = (
  weights: readonly [number, number, number, number],
): [number, number, number, number] => {
  const clean = weights.map((w) => (Number.isFinite(w) && w > 0 ? w : 0));
  const total = clean.reduce((sum, w) => sum + w, 0);
  if (total <= 0) return [255, 0, 0, 0];
  const scaled = clean.map((w) => (w / total) * 255);
  const bytes = scaled.map(Math.floor);
  let remaining = 255 - bytes.reduce((sum, b) => sum + b, 0);
  const order = [0, 1, 2, 3].sort(
    (left, right) =>
      scaled[right]! - bytes[right]! - (scaled[left]! - bytes[left]!) || left - right,
  );
  for (const slot of order) {
    if (remaining <= 0) break;
    bytes[slot] += 1;
    remaining -= 1;
  }
  return [bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!];
};

const fitsNormalizedSigned = (values: ArrayLike<number>): boolean => {
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i]!;
    if (!Number.isFinite(value) || Math.abs(value) > 1.000001) return false;
  }
  return true;
};

export const fitsNormalizedUnsigned = (values: ArrayLike<number>): boolean => {
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i]!;
    if (!Number.isFinite(value) || value < -0.000001 || value > 1.000001) return false;
  }
  return true;
};

const fitsIntegerUnsignedShort = (values: ArrayLike<number>): boolean => {
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i]!;
    if (
      !Number.isFinite(value) ||
      value < -1e-5 ||
      value > 65535 + 1e-5 ||
      Math.abs(value - Math.round(value)) > 1e-5
    ) {
      return false;
    }
  }
  return true;
};

export interface PositionBounds {
  readonly center: readonly [number, number, number];
  readonly halfExtent: readonly [number, number, number];
}

export interface UvTransform {
  readonly offset: readonly [number, number];
  readonly scale: readonly [number, number];
}

export const computePositionsBounds = (
  positionGroups: readonly ArrayLike<number>[],
): PositionBounds => {
  const min: [number, number, number] = [
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
  ];
  const max: [number, number, number] = [
    Number.NEGATIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ];
  for (const positions of positionGroups) {
    for (let i = 0; i < positions.length; i += 3) {
      for (let axis = 0; axis < 3; axis += 1) {
        const value = positions[i + axis]!;
        min[axis] = Math.min(min[axis]!, value);
        max[axis] = Math.max(max[axis]!, value);
      }
    }
  }
  if (!Number.isFinite(min[0])) {
    return { center: [0, 0, 0], halfExtent: [1, 1, 1] };
  }
  return {
    center: [(min[0] + max[0]) * 0.5, (min[1] + max[1]) * 0.5, (min[2] + max[2]) * 0.5],
    halfExtent: [
      Math.max((max[0] - min[0]) * 0.5, MIN_HALF_EXTENT),
      Math.max((max[1] - min[1]) * 0.5, MIN_HALF_EXTENT),
      Math.max((max[2] - min[2]) * 0.5, MIN_HALF_EXTENT),
    ],
  };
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

const computeUvTransform = (
  uvs: ArrayLike<number>,
): { readonly normalizedUvs: ArrayLike<number>; readonly transform?: UvTransform } => {
  if (uvs.length === 0) return { normalizedUvs: uvs };
  let minU = Number.POSITIVE_INFINITY;
  let maxU = Number.NEGATIVE_INFINITY;
  let minV = Number.POSITIVE_INFINITY;
  let maxV = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < uvs.length; i += 2) {
    const u = uvs[i]!;
    const v = uvs[i + 1]!;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  if (minU >= 0 && maxU <= 1 && minV >= 0 && maxV <= 1) {
    return { normalizedUvs: uvs };
  }
  const spanU = Math.max(maxU - minU, MIN_HALF_EXTENT);
  const spanV = Math.max(maxV - minV, MIN_HALF_EXTENT);
  const normalizedUvs = new Array<number>(uvs.length);
  for (let i = 0; i < uvs.length; i += 2) {
    normalizedUvs[i] = (uvs[i]! - minU) / spanU;
    normalizedUvs[i + 1] = (uvs[i + 1]! - minV) / spanV;
  }
  return {
    normalizedUvs,
    transform: { offset: [minU, minV], scale: [spanU, spanV] },
  };
};

export const encodeQuantizedUvs = (
  uvs: ArrayLike<number>,
): { readonly normalizedUvs: ArrayLike<number>; readonly transform?: UvTransform } =>
  fitsNormalizedUnsigned(uvs) || fitsIntegerUnsignedShort(uvs)
    ? { normalizedUvs: uvs }
    : computeUvTransform(uvs);

export interface VertexLayout {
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

const jointSkinLayout = (joints: ArrayLike<number> | undefined, attributeEnd: number) => {
  let jointComponentType: 5121 | 5123 = 5121;
  if (joints) {
    for (let i = 0; i < joints.length; i += 1) {
      if (joints[i]! > 255) {
        jointComponentType = 5123;
        break;
      }
    }
  }
  if (!joints) return { end: attributeEnd, jointComponentType };
  const jointSize = jointComponentType === 5123 ? 2 : 1;
  const jointOffset = alignTo(attributeEnd, jointSize);
  const weightOffset = jointOffset + jointSize * 4;
  return { jointOffset, weightOffset, end: weightOffset + 4, jointComponentType };
};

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

export const computeVertexLayout = (
  positions: ArrayLike<number>,
  normals: ArrayLike<number>,
  uvs: ArrayLike<number> | undefined,
  joints: ArrayLike<number> | undefined,
  colors: ArrayLike<number> | undefined,
  tangents?: ArrayLike<number>,
  quantizePos = true,
  uv1?: ArrayLike<number>,
  quantizeUv1 = true,
): VertexLayout => {
  const count = positions.length / 3;
  const colorComponentCount: 3 | 4 = colors?.length === count * 4 ? 4 : 3;
  const quantizedPosition = quantizePos && fitsNormalizedSigned(positions);
  const quantizedNormal = fitsNormalizedSigned(normals);
  const quantizedTangent = tangents !== undefined && fitsNormalizedSigned(tangents);
  const uvFlags = quantizeUvFlags(uvs, true);
  const uv1Flags = quantizeUvFlags(uv1, quantizeUv1);
  const normalOffset = align4(quantizedPosition ? 6 : 12);
  const normalEnd = normalOffset + (quantizedNormal ? 4 : 12);
  const tangentSlot = optionalOffset(tangents !== undefined, normalEnd, quantizedTangent ? 4 : 16);
  const uvSlot = optionalOffset(uvs !== undefined, tangentSlot.end, uvFlags.quantized ? 4 : 8);
  const uv1Slot = optionalOffset(uv1 !== undefined, uvSlot.end, uv1Flags.quantized ? 4 : 8);
  const colorSlot = optionalOffset(colors !== undefined, uv1Slot.end, 4);
  const skin = jointSkinLayout(joints, colorSlot.end);
  return {
    positionOffset: 0,
    normalOffset,
    ...(tangentSlot.offset === undefined ? {} : { tangentOffset: tangentSlot.offset }),
    ...(uvSlot.offset === undefined ? {} : { uvOffset: uvSlot.offset }),
    ...(uv1Slot.offset === undefined ? {} : { uv1Offset: uv1Slot.offset }),
    ...(colorSlot.offset === undefined ? {} : { colorOffset: colorSlot.offset }),
    colorComponentCount,
    ...(skin.jointOffset === undefined ? {} : { jointOffset: skin.jointOffset }),
    ...(skin.weightOffset === undefined ? {} : { weightOffset: skin.weightOffset }),
    stride: align4(skin.end),
    quantizedPosition,
    quantizedNormal,
    quantizedTangent,
    quantizedUv: uvFlags.quantized,
    uvNormalized: uvFlags.normalized,
    quantizedUv1: uv1Flags.quantized,
    uv1Normalized: uv1Flags.normalized,
    jointComponentType: skin.jointComponentType,
  };
};

const hasInvalidJoint = (joints: ArrayLike<number>, count: number): boolean => {
  if (joints.length !== count) return true;
  for (let i = 0; i < joints.length; i += 1) {
    const joint = joints[i]!;
    if (!Number.isSafeInteger(joint) || joint < 0 || joint > 65535) return true;
  }
  return false;
};

export const assertValidInterleavedInputs = (
  positions: ArrayLike<number>,
  normals: ArrayLike<number>,
  uvs: ArrayLike<number> | undefined,
  joints: ArrayLike<number> | undefined,
  colors: ArrayLike<number> | undefined,
  tangents?: ArrayLike<number>,
  uv1?: ArrayLike<number>,
): number => {
  if (positions.length % 3 !== 0 || normals.length !== positions.length) {
    throw new Error('glTF vertex positions and normals must be VEC3 pairs.');
  }
  const count = positions.length / 3;
  if (tangents && tangents.length !== count * 4) {
    throw new Error('glTF vertex tangents must be VEC4 matching position count.');
  }
  if (uvs && uvs.length !== count * 2) {
    throw new Error('glTF vertex UVs must match the position count.');
  }
  if (uv1 && uv1.length !== count * 2) {
    throw new Error('glTF vertex UV1s must match the position count.');
  }
  if (colors && colors.length !== count * 3 && colors.length !== count * 4) {
    throw new Error('glTF vertex COLOR_0 must match VEC3 or VEC4 position count.');
  }
  if (joints && hasInvalidJoint(joints, count)) {
    throw new Error('glTF rigid joint indices must match the position count.');
  }
  return count;
};

const normalizedByte = (value: number): number =>
  Math.round(Math.max(-1, Math.min(1, value)) * 127);
export const normalizedShort = (value: number): number =>
  Math.round(Math.max(-1, Math.min(1, value)) * 32767);
export const normalizedUnsignedShort = (value: number): number =>
  Math.round(Math.max(0, Math.min(1, value)) * 65535);

const RIGID_WEIGHT_BYTES = quantizeWeightBytes([1, 0, 0, 0]);

const writeUvPair = (
  view: DataView,
  base: number,
  vertex: number,
  uvs: ArrayLike<number>,
  attrOffset: number | undefined,
  quantized: boolean,
  normalized: boolean,
): void => {
  if (attrOffset === undefined) return;
  const stride = quantized ? 2 : 4;
  for (let c = 0; c < 2; c += 1) {
    const uv = uvs[vertex * 2 + c]!;
    const offset = base + attrOffset + c * stride;
    if (quantized)
      view.setUint16(offset, normalized ? normalizedUnsignedShort(uv) : Math.round(uv), true);
    else view.setFloat32(offset, uv, true);
  }
};

const writeVertexSkin = (
  view: DataView,
  base: number,
  jointIndex: number,
  layout: VertexLayout,
): void => {
  if (layout.jointOffset === undefined || layout.weightOffset === undefined) return;
  for (let c = 0; c < 4; c += 1) {
    const joint = c === 0 ? jointIndex : 0;
    if (layout.jointComponentType === 5123)
      view.setUint16(base + layout.jointOffset + c * 2, joint, true);
    else view.setUint8(base + layout.jointOffset + c, joint);
    view.setUint8(base + layout.weightOffset + c, RIGID_WEIGHT_BYTES[c]!);
  }
};

const writeVertexColor = (
  view: DataView,
  base: number,
  vertex: number,
  colors: ArrayLike<number>,
  layout: VertexLayout,
): void => {
  if (layout.colorOffset === undefined) return;
  const count = layout.colorComponentCount;
  for (let c = 0; c < count; c += 1) {
    const ch = Math.round(Math.max(0, Math.min(1, colors[vertex * count + c]!)) * 255);
    view.setUint8(base + layout.colorOffset + c, ch);
  }
};

const writeVertexTangent = (
  view: DataView,
  base: number,
  vertex: number,
  tangents: ArrayLike<number>,
  layout: VertexLayout,
): void => {
  if (layout.tangentOffset === undefined) return;
  const stride = layout.quantizedTangent ? 1 : 4;
  for (let c = 0; c < 4; c += 1) {
    const val = tangents[vertex * 4 + c]!;
    const off = base + layout.tangentOffset + c * stride;
    if (layout.quantizedTangent) view.setInt8(off, normalizedByte(val));
    else view.setFloat32(off, val, true);
  }
};

const writeVertexPosNorm = (
  view: DataView,
  base: number,
  v: number,
  positions: ArrayLike<number>,
  normals: ArrayLike<number>,
  layout: VertexLayout,
): void => {
  const posSize = layout.quantizedPosition ? 2 : 4;
  const normSize = layout.quantizedNormal ? 1 : 4;
  for (let c = 0; c < 3; c += 1) {
    const pVal = positions[v * 3 + c]!;
    if (layout.quantizedPosition) view.setInt16(base + c * posSize, normalizedShort(pVal), true);
    else view.setFloat32(base + c * posSize, pVal, true);
    const nVal = normals[v * 3 + c]!;
    const nOff = base + layout.normalOffset + c * normSize;
    if (layout.quantizedNormal) view.setInt8(nOff, normalizedByte(nVal));
    else view.setFloat32(nOff, nVal, true);
  }
};

export const encodeInterleavedVertices = (
  count: number,
  layout: VertexLayout,
  positions: ArrayLike<number>,
  normals: ArrayLike<number>,
  uvs: ArrayLike<number> | undefined,
  joints: ArrayLike<number> | undefined,
  colors: ArrayLike<number> | undefined,
  tangents: ArrayLike<number> | undefined,
  uv1?: ArrayLike<number>,
): Uint8Array => {
  const bytes = new Uint8Array(count * layout.stride);
  const view = new DataView(bytes.buffer);
  for (let v = 0; v < count; v += 1) {
    const base = v * layout.stride;
    writeVertexPosNorm(view, base, v, positions, normals, layout);
    if (tangents) writeVertexTangent(view, base, v, tangents, layout);
    if (uvs)
      writeUvPair(view, base, v, uvs, layout.uvOffset, layout.quantizedUv, layout.uvNormalized);
    if (uv1)
      writeUvPair(view, base, v, uv1, layout.uv1Offset, layout.quantizedUv1, layout.uv1Normalized);
    if (colors) writeVertexColor(view, base, v, colors, layout);
    if (joints) writeVertexSkin(view, base, joints[v]!, layout);
  }
  return bytes;
};

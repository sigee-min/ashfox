import { align4 } from '@ashfox/internal-contracts';
import type { GltfAccessor, GltfBufferView } from '../contract';
import {
  allFinite,
  allNormalizedSigned,
  assertValidInterleavedInputs,
  computeVertexLayout,
  fitsNormalizedUnsigned,
  hasUint32Index,
  mapNormalizedShort,
  quantizeWeightBytes,
  type VertexLayout,
} from './vertexLayout';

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
  color?: number;
  joints?: number;
  weights?: number;
}

const normalizedByte = (value: number): number =>
  Math.round(Math.max(-1, Math.min(1, value)) * 127);
const normalizedShort = (value: number): number =>
  Math.round(Math.max(-1, Math.min(1, value)) * 32767);
const normalizedUnsignedShort = (value: number): number =>
  Math.round(Math.max(0, Math.min(1, value)) * 65535);

const writePositionComponent = (view: DataView, offset: number, value: number, q: boolean): void =>
  q ? view.setInt16(offset, normalizedShort(value), true) : view.setFloat32(offset, value, true);

const writeNormalComponent = (view: DataView, offset: number, value: number, q: boolean): void =>
  q ? view.setInt8(offset, normalizedByte(value)) : view.setFloat32(offset, value, true);

const writeVertexUv = (
  view: DataView,
  base: number,
  vertex: number,
  uvs: ArrayLike<number>,
  layout: VertexLayout,
): void => {
  if (layout.uvOffset === undefined) return;
  const stride = layout.quantizedUv ? 2 : 4;
  for (let component = 0; component < 2; component += 1) {
    const uv = uvs[vertex * 2 + component]!;
    const offset = base + layout.uvOffset + component * stride;
    if (layout.quantizedUv) {
      const enc = layout.uvNormalized ? normalizedUnsignedShort(uv) : Math.round(uv);
      view.setUint16(offset, enc, true);
    } else {
      view.setFloat32(offset, uv, true);
    }
  }
};

/** Rigid skinning binds each vertex fully to one joint: (255, 0, 0, 0) sums to 255. */
const RIGID_WEIGHT_BYTES = quantizeWeightBytes([1, 0, 0, 0]);

const writeVertexSkin = (
  view: DataView,
  base: number,
  jointIndex: number,
  layout: VertexLayout,
): void => {
  if (layout.jointOffset === undefined || layout.weightOffset === undefined) return;
  for (let component = 0; component < 4; component += 1) {
    const joint = component === 0 ? jointIndex : 0;
    if (layout.jointComponentType === 5123) {
      view.setUint16(base + layout.jointOffset + component * 2, joint, true);
    } else {
      view.setUint8(base + layout.jointOffset + component, joint);
    }
    view.setUint8(base + layout.weightOffset + component, RIGID_WEIGHT_BYTES[component]!);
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
  for (let component = 0; component < count; component += 1) {
    const channel = Math.round(Math.max(0, Math.min(1, colors[vertex * count + component]!)) * 255);
    view.setUint8(base + layout.colorOffset + component, channel);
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
  for (let component = 0; component < 4; component += 1) {
    const value = tangents[vertex * 4 + component]!;
    const offset = base + layout.tangentOffset + component * stride;
    if (layout.quantizedTangent) {
      view.setInt8(offset, normalizedByte(value));
    } else {
      view.setFloat32(offset, value, true);
    }
  }
};

const encodeInterleavedVertices = (
  count: number,
  layout: VertexLayout,
  positions: ArrayLike<number>,
  normals: ArrayLike<number>,
  uvs: ArrayLike<number> | undefined,
  joints: ArrayLike<number> | undefined,
  colors: ArrayLike<number> | undefined,
  tangents: ArrayLike<number> | undefined,
): Uint8Array => {
  const bytes = new Uint8Array(count * layout.stride);
  const view = new DataView(bytes.buffer);
  const posSize = layout.quantizedPosition ? 2 : 4;
  const normSize = layout.quantizedNormal ? 1 : 4;
  for (let vertex = 0; vertex < count; vertex += 1) {
    const base = vertex * layout.stride;
    for (let component = 0; component < 3; component += 1) {
      writePositionComponent(
        view,
        base + component * posSize,
        positions[vertex * 3 + component]!,
        layout.quantizedPosition,
      );
      writeNormalComponent(
        view,
        base + layout.normalOffset + component * normSize,
        normals[vertex * 3 + component]!,
        layout.quantizedNormal,
      );
    }
    if (tangents) writeVertexTangent(view, base, vertex, tangents, layout);
    if (uvs) writeVertexUv(view, base, vertex, uvs, layout);
    if (colors) writeVertexColor(view, base, vertex, colors, layout);
    if (joints) writeVertexSkin(view, base, joints[vertex]!, layout);
  }
  return bytes;
};

const optionalComponentProps = (
  quantized: boolean,
  quantizedType: 5120 | 5123,
  normalized = true,
) =>
  quantized
    ? normalized
      ? ({ componentType: quantizedType, normalized: true } as const)
      : ({ componentType: quantizedType } as const)
    : ({ componentType: 5126 } as const);

interface GltfBinaryWriterOptions {
  readonly deferVertexCache?: boolean;
}

export class GltfBinaryWriter {
  private readonly chunks: { readonly offset: number; readonly bytes: Uint8Array }[] = [];
  private totalLength = 0;
  readonly deferVertexCache: boolean;
  readonly state: GltfBinaryState = {
    bufferViews: [],
    accessors: [],
    usesMeshQuantization: false,
  };

  constructor(options?: GltfBinaryWriterOptions) {
    this.deferVertexCache = options?.deferVertexCache ?? false;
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
    for (let index = 0; index < values.length; index += 1) {
      view.setFloat32(index * 4, values[index]!, true);
    }
    const bufferView = this.append(bytes, target);
    const count = values.length / componentCount;
    const accessor: GltfAccessor = {
      bufferView,
      componentType: 5126,
      count,
      type: ({ 1: 'SCALAR', 2: 'VEC2', 3: 'VEC3', 4: 'VEC4' } as const)[componentCount],
      ...(includeBounds ? this.bounds(values, componentCount) : {}),
    };
    return this.addAccessor(accessor);
  }

  addNormalizedShortAccessor(values: ArrayLike<number>, componentCount: 4): number {
    if (values.length % componentCount !== 0 || !allNormalizedSigned(values)) {
      throw new Error('Normalized glTF VEC4 values must be finite and in range.');
    }
    const bytes = new Uint8Array(values.length * 2);
    const view = new DataView(bytes.buffer);
    for (let index = 0; index < values.length; index += 1) {
      view.setInt16(index * 2, normalizedShort(values[index]!), true);
    }
    const bufferView = this.append(bytes);
    return this.addAccessor({
      bufferView,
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
    const encoded = mapNormalizedShort(values, normalizedShort);
    const count = values.length / 3;
    // glTF 2.0 KHR_mesh_quantization requires VEC3 SHORT vertex attributes to be 4-byte aligned (stride 8).
    const padded = new Int16Array(count * 4);
    for (let i = 0; i < count; i += 1) {
      padded[i * 4] = encoded[i * 3]!;
      padded[i * 4 + 1] = encoded[i * 3 + 1]!;
      padded[i * 4 + 2] = encoded[i * 3 + 2]!;
    }
    const bytes = new Uint8Array(padded.buffer, padded.byteOffset, padded.byteLength);
    this.state.usesMeshQuantization = true;
    const bufferView = this.append(bytes, target, 8);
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
    if (!unsigned && !signed) {
      return this.addFloatAccessor(values, 2, false, target);
    }
    this.state.usesMeshQuantization = true;
    const bytes = new Uint8Array(values.length * 2);
    const view = new DataView(bytes.buffer);
    for (let index = 0; index < values.length; index += 1) {
      if (unsigned) {
        view.setUint16(index * 2, normalizedUnsignedShort(values[index]!), true);
      } else {
        view.setInt16(index * 2, normalizedShort(values[index]!), true);
      }
    }
    const bufferView = this.append(bytes, target);
    return this.addAccessor({
      bufferView,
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
    for (let index = 0; index < values.length; index += 1) {
      view.setFloat32(index * 4, values[index]!, true);
    }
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
  ): GltfVertexAccessors {
    const count = assertValidInterleavedInputs(positions, normals, uvs, joints, colors, tangents);
    const layout = computeVertexLayout(positions, normals, uvs, joints, colors, tangents);
    const b = encodeInterleavedVertices(
      count,
      layout,
      positions,
      normals,
      uvs,
      joints,
      colors,
      tangents,
    );
    this.state.usesMeshQuantization ||=
      layout.quantizedPosition ||
      layout.quantizedNormal ||
      layout.quantizedTangent ||
      layout.quantizedUv;
    const bufferView = this.append(b, 34962, layout.stride);
    const encPos = layout.quantizedPosition
      ? mapNormalizedShort(positions, normalizedShort)
      : positions;
    const result: GltfVertexAccessors = {
      position: this.addAccessor({
        bufferView,
        byteOffset: layout.positionOffset,
        componentType: layout.quantizedPosition ? 5122 : 5126,
        ...(layout.quantizedPosition ? { normalized: true } : {}),
        count,
        type: 'VEC3',
        ...this.bounds(encPos, 3),
      }),
      normal: this.addAccessor({
        bufferView,
        byteOffset: layout.normalOffset,
        componentType: layout.quantizedNormal ? 5120 : 5126,
        ...(layout.quantizedNormal ? { normalized: true } : {}),
        count,
        type: 'VEC3',
      }),
    };
    this.appendOptionalAttrs(
      result,
      bufferView,
      count,
      layout,
      uvs !== undefined,
      colors !== undefined,
      tangents !== undefined,
    );
    if (joints) this.appendSkinAttrs(result, bufferView, count, layout);
    return result;
  }

  private appendOptionalAttrs(
    result: GltfVertexAccessors,
    bv: number,
    count: number,
    layout: VertexLayout,
    hasUvs: boolean,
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

  private appendSkinAttrs(
    result: GltfVertexAccessors,
    bv: number,
    count: number,
    layout: VertexLayout,
  ): void {
    if (layout.jointOffset === undefined || layout.weightOffset === undefined) return;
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

  addIndexAccessor(values: ArrayLike<number>, target: 34963 = 34963): number {
    const useUint32 = hasUint32Index(values);
    const bytes = new Uint8Array(values.length * (useUint32 ? 4 : 2));
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < values.length; i += 1) {
      if (useUint32) view.setUint32(i * 4, values[i]!, true);
      else view.setUint16(i * 2, values[i]!, true);
    }
    const bufferView = this.append(bytes, target);
    return this.addAccessor({
      bufferView,
      componentType: useUint32 ? 5125 : 5123,
      count: values.length,
      type: 'SCALAR',
    });
  }

  addBufferView(bytes: Uint8Array): number {
    return this.append(bytes);
  }

  toUint8Array(): Uint8Array {
    const result = new Uint8Array(this.totalLength);
    for (let index = 0; index < this.chunks.length; index += 1) {
      const chunk = this.chunks[index]!;
      result.set(chunk.bytes, chunk.offset);
    }
    return result;
  }

  private addAccessor(accessor: GltfAccessor): number {
    this.state.accessors.push(accessor);
    return this.state.accessors.length - 1;
  }

  private bounds(
    values: ArrayLike<number>,
    componentCount: 1 | 2 | 3 | 4,
  ): Pick<GltfAccessor, 'min' | 'max'> {
    if (values.length === 0) return {};
    const min = new Array<number>(componentCount).fill(Number.POSITIVE_INFINITY);
    const max = new Array<number>(componentCount).fill(Number.NEGATIVE_INFINITY);
    for (let index = 0; index < values.length; index += componentCount) {
      for (let component = 0; component < componentCount; component += 1) {
        const value = values[index + component]!;
        min[component] = Math.min(min[component]!, value);
        max[component] = Math.max(max[component]!, value);
      }
    }
    return { min, max };
  }

  private append(bytes: Uint8Array, target?: 34962 | 34963, byteStride?: number): number {
    const byteOffset = align4(this.totalLength);
    if (bytes.byteLength > 0) {
      this.chunks.push({ offset: byteOffset, bytes });
    }
    this.totalLength = byteOffset + bytes.byteLength;
    this.state.bufferViews.push({
      buffer: 0,
      byteOffset,
      byteLength: bytes.byteLength,
      ...(byteStride === undefined ? {} : { byteStride }),
      ...(target ? { target } : {}),
    });
    return this.state.bufferViews.length - 1;
  }
}

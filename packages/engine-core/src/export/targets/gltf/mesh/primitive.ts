import type { LinearVertexColors } from '../../../../textures/vertexColor';
import type { GltfBinaryWriter } from './binary';
import type { GltfPrimitive } from '../contract';
import { computeOrthogonalTangents } from './tangent';
import { optimizeVertexCache, remapVertexAttribute, vertexFetchRemap } from './vertexCache';
import {
  encodeQuantizedUvs,
  normalizePositionsWithBounds,
  type PositionBounds,
  type UvTransform,
} from './vertexLayout';
import { weldPrimitiveGeometry } from './weld';
import { quantizeUnitByte } from './unitByte';
import {
  POM_BOUNDS_ATTRIBUTE,
  POM_BOUNDS_LAYOUT,
} from '../../../../../../../packages/library/sdk/spec/surface';
import { WORLD_LIGHT_BAKE_ATTRIBUTE } from '../../../../../../../packages/library/sdk/spec/worldManifest';

interface PrimitiveStreams {
  readonly positions: ArrayLike<number>;
  readonly normals: ArrayLike<number>;
  readonly uvs: ArrayLike<number> | undefined;
  readonly uv1?: ArrayLike<number> | undefined;
  readonly waterDepth?: ArrayLike<number> | undefined;
  readonly waterCascade?: ArrayLike<number> | undefined;
  readonly skyAccess?: ArrayLike<number> | undefined;
  readonly skyExposure?: ArrayLike<number> | undefined;
  readonly pomBounds?: ArrayLike<number> | undefined;
  readonly lightBake?: ArrayLike<number> | undefined;
  readonly joints: ArrayLike<number> | undefined;
  readonly colors: ArrayLike<number> | undefined;
  readonly tangents: ArrayLike<number> | undefined;
  readonly indices: ArrayLike<number>;
}

const remapOptional = (
  values: ArrayLike<number> | undefined,
  vertexCount: number,
  remap: Uint32Array,
): number[] | undefined =>
  values === undefined
    ? undefined
    : remapVertexAttribute(values, values.length / vertexCount, remap);

// The light bake view follows the legacy meshopt remap; it must not alter vertex ordering.
const hasSeparateAttributeViews = (streams: PrimitiveStreams): boolean =>
  streams.waterDepth !== undefined ||
  streams.waterCascade !== undefined ||
  streams.skyAccess !== undefined ||
  streams.skyExposure !== undefined;

const remapStreams = (
  streams: PrimitiveStreams,
  vertexCount: number,
  remap: Uint32Array,
  indices: Uint32Array,
): PrimitiveStreams => ({
  positions: remapVertexAttribute(streams.positions, 3, remap),
  normals: remapVertexAttribute(streams.normals, 3, remap),
  uvs: remapOptional(streams.uvs, vertexCount, remap),
  uv1: remapOptional(streams.uv1, vertexCount, remap),
  waterDepth: remapOptional(streams.waterDepth, vertexCount, remap),
  waterCascade: remapOptional(streams.waterCascade, vertexCount, remap),
  skyAccess: remapOptional(streams.skyAccess, vertexCount, remap),
  skyExposure: remapOptional(streams.skyExposure, vertexCount, remap),
  pomBounds: remapOptional(streams.pomBounds, vertexCount, remap),
  lightBake: remapOptional(streams.lightBake, vertexCount, remap),
  joints: remapOptional(streams.joints, vertexCount, remap),
  colors: remapOptional(streams.colors, vertexCount, remap),
  tangents: remapOptional(streams.tangents, vertexCount, remap),
  indices,
});

/**
 * Orders every emitted triangle list for the post-transform vertex cache and vertex
 * fetch. Portable output (and any stream the library reorder in `meshopt.ts` skips) relies
 * on this; every vertex stream is permuted with the same remap and the triangle set is
 * unchanged.
 */
const cacheOrderedStreams = (streams: PrimitiveStreams): PrimitiveStreams => {
  const vertexCount = streams.positions.length / 3;
  const order = optimizeVertexCache(streams.indices, vertexCount);
  if (order.remap === null) return { ...streams, indices: order.indices };
  return remapStreams(streams, vertexCount, order.remap, order.indices);
};

/**
 * Canonicalizes vertex numbering to first-use order without changing triangle order.
 * Used when welding reused the input streams and no downstream reorder (Tipsify or
 * Meshopt) will establish a deterministic vertex order.
 */
const firstUseOrderedStreams = (streams: PrimitiveStreams): PrimitiveStreams => {
  const vertexCount = streams.positions.length / 3;
  if (vertexCount === 0 || streams.indices.length === 0) return streams;
  const remap = vertexFetchRemap(streams.indices, vertexCount);
  if (remap === null) return streams;
  const indices = new Uint32Array(streams.indices.length);
  for (let i = 0; i < streams.indices.length; i += 1) {
    indices[i] = remap[streams.indices[i]!]!;
  }
  return remapStreams(streams, vertexCount, remap, indices);
};

const preparePrimitiveStreams = (
  streams: PrimitiveStreams,
  deferVertexCache = false,
): PrimitiveStreams => {
  const welded =
    streams.positions.length >= 9 && streams.indices.length >= 3 && streams.indices.length % 3 === 0
      ? weldPrimitiveGeometry({
          positions: streams.positions,
          normals: streams.normals,
          uvs: streams.uvs,
          uv1: streams.uv1,
          waterDepth: streams.waterDepth,
          waterCascade: streams.waterCascade,
          skyAccess: streams.skyAccess,
          skyExposure: streams.skyExposure,
          lightBake: streams.lightBake,
          pomBounds: streams.pomBounds,
          joints: streams.joints,
          colors: streams.colors,
          tangents: streams.tangents,
          indices: streams.indices,
        })
      : null;
  const resolved =
    welded && welded.indices.length > 0 && welded.positions !== streams.positions
      ? {
          positions: welded.positions,
          normals: welded.normals,
          uvs: welded.uvs,
          uv1: welded.uv1,
          waterDepth: welded.waterDepth,
          waterCascade: welded.waterCascade,
          skyAccess: welded.skyAccess,
          skyExposure: welded.skyExposure,
          lightBake: welded.lightBake,
          pomBounds: welded.pomBounds,
          joints: welded.joints,
          colors: welded.colors,
          tangents: welded.tangents,
          indices: welded.indices,
        }
      : streams;
  const reusedInput =
    welded !== null && welded.indices.length > 0 && welded.positions === streams.positions;
  if (!deferVertexCache) {
    return reusedInput && resolved.indices.length < 6
      ? firstUseOrderedStreams(resolved)
      : cacheOrderedStreams(resolved);
  }
  return reusedInput && hasSeparateAttributeViews(resolved)
    ? firstUseOrderedStreams(resolved)
    : resolved;
};

/** A `COLOR_0` attribute entry; only this module names the attribute. */
export interface VertexColorAttribute {
  readonly COLOR_0?: number;
}

/** The single place a `COLOR_0` attribute is named; accessors carry linear vertex colors. */
export const vertexColorAttribute = (accessor: number | undefined): VertexColorAttribute =>
  accessor === undefined ? {} : { COLOR_0: accessor };

/**
 * Writes a linear vertex color stream as a normalized UNSIGNED_BYTE VEC4 accessor (used by
 * primitives that do not go through the interleaved writer) and returns its attribute.
 */
export const addVertexColorAttribute = (
  writer: GltfBinaryWriter,
  colors: LinearVertexColors,
): VertexColorAttribute => {
  if (colors.stride !== 4) throw new Error('Standalone COLOR_0 accessors must be VEC4.');
  const bytes = new Uint8Array(colors.values.length);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Math.round(Math.max(0, Math.min(1, colors.values[i]!)) * 255);
  }
  const bufferView = writer.addBufferView(bytes);
  writer.state.bufferViews[bufferView]!.target = 34962;
  writer.state.accessors.push({
    bufferView,
    componentType: 5121,
    normalized: true,
    count: bytes.length / 4,
    type: 'VEC4',
  });
  return vertexColorAttribute(writer.state.accessors.length - 1);
};

const addFloatAttribute = (
  writer: GltfBinaryWriter,
  values: ArrayLike<number>,
  type: 'VEC2' | 'VEC3' | 'SCALAR',
): number => {
  const f32 = new Float32Array(values.length);
  for (let i = 0; i < values.length; i += 1) f32[i] = values[i]!;
  const bufferView = writer.addBufferView(
    new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength),
  );
  writer.state.bufferViews[bufferView]!.target = 34962;
  const comps = type === 'VEC3' ? 3 : type === 'VEC2' ? 2 : 1;
  writer.state.accessors.push({
    bufferView,
    componentType: 5126,
    count: f32.length / comps,
    type,
  });
  return writer.state.accessors.length - 1;
};

/** Byte stride of a unit-byte view: glTF vertex elements must sit on 4-byte boundaries. */
const UNIT_BYTE_STRIDE = 4;

/**
 * Writes a unit scalar (`_SKY_ACCESS`, `_SKY_EXPOSURE`) as a normalized UNSIGNED_BYTE SCALAR
 * (decoded to `[0, 1]` by every importer). Each element occupies one byte of a 4-byte-strided view so the accessor stays
 * aligned; the zero padding is what EXT_meshopt_compression's attribute filter removes.
 */
export const addUnitByteAttribute = (
  writer: GltfBinaryWriter,
  values: ArrayLike<number>,
): number => {
  const bytes = new Uint8Array(values.length * UNIT_BYTE_STRIDE);
  for (let i = 0; i < values.length; i += 1) {
    bytes[i * UNIT_BYTE_STRIDE] = quantizeUnitByte(values[i]!);
  }
  const bufferView = writer.addBufferView(bytes);
  const view = writer.state.bufferViews[bufferView]!;
  view.target = 34962;
  view.byteStride = UNIT_BYTE_STRIDE;
  writer.state.accessors.push({
    bufferView,
    componentType: 5121,
    normalized: true,
    count: values.length,
    type: 'SCALAR',
  });
  return writer.state.accessors.length - 1;
};

/**
 * A `_LIGHT_BAKE` byte stream (4 per vertex) when it covers every vertex, `undefined` when it is
 * empty; a partial stream means an emitter skipped the light sampler and fails loudly.
 */
export const lightBakeStream = (
  bytes: readonly number[] | undefined,
  vertexCount: number,
): readonly number[] | undefined => {
  if (!bytes || bytes.length === 0) return undefined;
  if (bytes.length !== vertexCount * 4) {
    throw new Error(
      `${WORLD_LIGHT_BAKE_ATTRIBUTE} covers ${bytes.length / 4} of ${vertexCount} vertices`,
    );
  }
  return bytes;
};

/** Writes `_LIGHT_BAKE` bytes as a normalized UNSIGNED_BYTE VEC4 accessor in its own view. */
const addLightBakeAttribute = (writer: GltfBinaryWriter, bytes: ArrayLike<number>): number => {
  const bufferView = writer.addBufferView(Uint8Array.from(bytes));
  const view = writer.state.bufferViews[bufferView]!;
  view.target = 34962;
  view.byteStride = 4;
  writer.state.accessors.push({
    bufferView,
    componentType: 5121,
    normalized: true,
    count: bytes.length / 4,
    type: 'VEC4',
  });
  return writer.state.accessors.length - 1;
};

function addPomBounds(writer: GltfBinaryWriter, values: ArrayLike<number>): number {
  const { byteStride, components, max, ...layout } = POM_BOUNDS_LAYOUT;
  const data = Uint16Array.from(values, (v) => Math.round(v * max));
  const bufferView = writer.addBufferView(new Uint8Array(data.buffer));
  Object.assign(writer.state.bufferViews[bufferView]!, { target: 34962, byteStride });
  return (
    writer.state.accessors.push({ ...layout, bufferView, count: data.length / components }) - 1
  );
}

const pomAttribute = (writer: GltfBinaryWriter, streams: PrimitiveStreams) =>
  streams.pomBounds ? { [POM_BOUNDS_ATTRIBUTE]: addPomBounds(writer, streams.pomBounds) } : {};
const buildPrimitiveAttributes = (
  writer: GltfBinaryWriter,
  streams: PrimitiveStreams,
): GltfPrimitive['attributes'] => {
  const attr = writer.addInterleavedVertexAccessors(
    streams.positions,
    streams.normals,
    streams.uvs,
    streams.joints,
    streams.colors,
    streams.tangents,
    true,
    streams.uv1,
  );
  const depthAcc = streams.waterDepth
    ? addFloatAttribute(writer, streams.waterDepth, 'SCALAR')
    : undefined;
  const cascadeAcc = streams.waterCascade
    ? addFloatAttribute(writer, streams.waterCascade, 'VEC3')
    : undefined;
  const skyAccessAcc = streams.skyAccess
    ? addUnitByteAttribute(writer, streams.skyAccess)
    : undefined;
  const skyExposureAcc = streams.skyExposure
    ? addUnitByteAttribute(writer, streams.skyExposure)
    : undefined;
  const lightBakeAcc = streams.lightBake
    ? addLightBakeAttribute(writer, streams.lightBake)
    : undefined;
  return {
    POSITION: attr.position,
    NORMAL: attr.normal,
    ...(attr.tangent !== undefined ? { TANGENT: attr.tangent } : {}),
    ...(attr.uv !== undefined ? { TEXCOORD_0: attr.uv } : {}),
    ...(attr.uv1 !== undefined ? { TEXCOORD_1: attr.uv1 } : {}),
    ...(depthAcc !== undefined ? { _WATER_DEPTH: depthAcc } : {}),
    ...(cascadeAcc !== undefined ? { _WATER_CASCADE: cascadeAcc } : {}),
    ...(skyAccessAcc !== undefined ? { _SKY_ACCESS: skyAccessAcc } : {}),
    ...(skyExposureAcc !== undefined ? { _SKY_EXPOSURE: skyExposureAcc } : {}),
    ...(lightBakeAcc !== undefined ? { [WORLD_LIGHT_BAKE_ATTRIBUTE]: lightBakeAcc } : {}),
    ...pomAttribute(writer, streams),
    ...vertexColorAttribute(attr.color),
    ...(attr.joints !== undefined && attr.weights !== undefined
      ? { JOINTS_0: attr.joints, WEIGHTS_0: attr.weights }
      : {}),
  };
};

export const compileGltfPrimitive = (
  writer: GltfBinaryWriter,
  positions: ArrayLike<number>,
  normals: ArrayLike<number>,
  uvs: ArrayLike<number> | undefined,
  joints: ArrayLike<number> | undefined,
  material: number | undefined,
  indices: ArrayLike<number>,
  colors?: LinearVertexColors,
  tangents?: ArrayLike<number>,
  uv1?: ArrayLike<number>,
  waterDepth?: ArrayLike<number>,
  waterCascade?: ArrayLike<number>,
  skyAccess?: ArrayLike<number>,
  skyExposure?: ArrayLike<number>,
  lightBake?: ArrayLike<number>,
  pomBounds?: ArrayLike<number>,
): GltfPrimitive => {
  const streams = preparePrimitiveStreams(
    {
      positions,
      normals,
      uvs,
      uv1,
      waterDepth,
      waterCascade,
      skyAccess,
      skyExposure,
      lightBake,
      pomBounds,
      joints,
      colors: colors?.values,
      tangents,
      indices,
    },
    writer.deferVertexCache,
  );
  return {
    attributes: buildPrimitiveAttributes(writer, streams),
    indices: writer.addIndexAccessor(streams.indices),
    ...(material !== undefined ? { material } : {}),
    mode: 4,
  };
};

export const compileQuantizedGltfPrimitive = (
  writer: GltfBinaryWriter,
  positions: ArrayLike<number>,
  normals: ArrayLike<number>,
  uvs: ArrayLike<number> | undefined,
  indices: ArrayLike<number>,
  bounds: PositionBounds,
  resolveMaterial: (uvTransform: UvTransform | undefined) => number | undefined,
  colors?: LinearVertexColors,
  includeTangents?: (material: number | undefined) => boolean,
  uv1?: ArrayLike<number>,
  skyAccess?: ArrayLike<number>,
  skyExposure?: ArrayLike<number>,
  lightBake?: ArrayLike<number>,
  pomBounds?: ArrayLike<number>,
): GltfPrimitive => {
  const qPositions = normalizePositionsWithBounds(positions, bounds);
  const uvResult = uvs !== undefined ? encodeQuantizedUvs(uvs) : undefined;
  const qUvs = uvResult ? uvResult.normalizedUvs : uvs;
  const matIdx = resolveMaterial(uvResult?.transform);
  const tangents =
    includeTangents?.(matIdx) && uvs !== undefined && indices.length >= 3
      ? computeOrthogonalTangents(positions, normals, uvs, indices)
      : undefined;
  return compileGltfPrimitive(
    writer,
    qPositions,
    normals,
    qUvs,
    undefined,
    matIdx,
    indices,
    colors,
    tangents,
    uv1,
    undefined,
    undefined,
    skyAccess,
    skyExposure,
    lightBake,
    pomBounds,
  );
};

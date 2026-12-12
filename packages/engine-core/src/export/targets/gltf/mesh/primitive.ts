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
  WORLD_FACE_EDGE,
  WORLD_FACE_ST_ATTRIBUTE,
  WORLD_LIGHT_BAKE_ATTRIBUTE,
  WORLD_SKY_EDGE_ATTRIBUTE,
} from '../../../../../../../library/sdk/spec/worldManifest';

interface PrimitiveStreams {
  readonly positions: ArrayLike<number>;
  readonly normals: ArrayLike<number>;
  readonly uvs: ArrayLike<number> | undefined;
  readonly uv1?: ArrayLike<number> | undefined;
  readonly waterDepth?: ArrayLike<number> | undefined;
  readonly waterCascade?: ArrayLike<number> | undefined;
  readonly skyAccess?: ArrayLike<number> | undefined;
  readonly skyExposure?: ArrayLike<number> | undefined;
  readonly lightBake?: ArrayLike<number> | undefined;
  readonly faceEdge?: ArrayLike<number> | undefined;
  readonly faceSt?: ArrayLike<number> | undefined;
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

const hasSkyEdgeView = (streams: PrimitiveStreams): boolean =>
  streams.skyAccess !== undefined ||
  streams.skyExposure !== undefined ||
  streams.faceEdge !== undefined ||
  streams.faceSt !== undefined;

// Keep deferred output deterministic before any optional Meshopt reorder.
const hasSeparateAttributeViews = (streams: PrimitiveStreams): boolean =>
  streams.waterDepth !== undefined || streams.waterCascade !== undefined || hasSkyEdgeView(streams);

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
  lightBake: remapOptional(streams.lightBake, vertexCount, remap),
  faceEdge: remapOptional(streams.faceEdge, vertexCount, remap),
  faceSt: remapOptional(streams.faceSt, vertexCount, remap),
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
          faceEdge: streams.faceEdge,
          faceSt: streams.faceSt,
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
          faceEdge: welded.faceEdge,
          faceSt: welded.faceSt,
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

/**
 * A face-edge byte stream (2 per vertex) when it covers every vertex, `undefined` when empty.
 */
export const faceEdgeStream = (
  bytes: readonly number[] | undefined,
  vertexCount: number,
): readonly number[] | undefined => {
  if (!bytes || bytes.length === 0) return undefined;
  if (bytes.length !== vertexCount * 2) {
    throw new Error(
      `${WORLD_SKY_EDGE_ATTRIBUTE} face-edge stream covers ${bytes.length / 2} of ${vertexCount} vertices`,
    );
  }
  return bytes;
};

/**
 * A `_FACE_ST` byte stream (2 per vertex) when it covers every vertex, `undefined` when empty.
 */
export const faceStStream = (
  bytes: readonly number[] | undefined,
  vertexCount: number,
): readonly number[] | undefined => {
  if (!bytes || bytes.length === 0) return undefined;
  if (bytes.length !== vertexCount * 2) {
    throw new Error(
      `${WORLD_FACE_ST_ATTRIBUTE} covers ${bytes.length / 2} of ${vertexCount} vertices`,
    );
  }
  return bytes;
};

/**
 * Writes `_SKY_EDGE` (`VEC4` normalized `UNSIGNED_BYTE` @0: `.x` skyAccess, `.y` skyExposure,
 * `.zw` 16 face-edge bits) and optional `_FACE_ST` (`VEC2` `UNSIGNED_BYTE` @4) into one
 * 8-byte-strided vertex `bufferView`.
 */
export const addSkyEdgeAttributes = (
  writer: GltfBinaryWriter,
  vertexCount: number,
  skyAccess: ArrayLike<number> | undefined,
  skyExposure: ArrayLike<number> | undefined,
  faceEdge: ArrayLike<number> | undefined,
  faceSt: ArrayLike<number> | undefined,
): { readonly skyEdge: number; readonly faceSt?: number } => {
  const stride = WORLD_FACE_EDGE.viewByteStride;
  const skyEdgeOff = WORLD_FACE_EDGE.skyEdgeByteOffset;
  const stOff = WORLD_FACE_EDGE.stByteOffset;
  const bytes = new Uint8Array(vertexCount * stride);
  for (let i = 0; i < vertexCount; i += 1) {
    const dst = i * stride;
    const src2 = i * 2;
    bytes[dst + skyEdgeOff] = skyAccess ? quantizeUnitByte(skyAccess[i]!) : 255;
    bytes[dst + skyEdgeOff + 1] = skyExposure ? quantizeUnitByte(skyExposure[i]!) : 255;
    bytes[dst + skyEdgeOff + 2] = faceEdge ? faceEdge[src2]! & 0xff : 0;
    bytes[dst + skyEdgeOff + 3] = faceEdge ? faceEdge[src2 + 1]! & 0x0f : 0;
    if (faceSt) {
      bytes[dst + stOff] = faceSt[src2]! & 0xff;
      bytes[dst + stOff + 1] = faceSt[src2 + 1]! & 0xff;
    }
  }
  const bufferView = writer.addBufferView(bytes);
  const view = writer.state.bufferViews[bufferView]!;
  view.target = 34962;
  view.byteStride = stride;
  const skyEdgeAcc = writer.state.accessors.length;
  writer.state.accessors.push({
    bufferView,
    ...(skyEdgeOff > 0 ? { byteOffset: skyEdgeOff } : {}),
    componentType: 5121,
    normalized: true,
    count: vertexCount,
    type: 'VEC4',
  });
  if (!faceSt) return { skyEdge: skyEdgeAcc };
  const faceStAcc = writer.state.accessors.length;
  writer.state.accessors.push({
    bufferView,
    ...(stOff > 0 ? { byteOffset: stOff } : {}),
    componentType: 5121,
    count: vertexCount,
    type: 'VEC2',
  });
  return { skyEdge: skyEdgeAcc, faceSt: faceStAcc };
};

const skyEdgeAttributeEntries = (
  skyEdgeAccs: { readonly skyEdge: number; readonly faceSt?: number } | undefined,
): Partial<GltfPrimitive['attributes']> =>
  skyEdgeAccs === undefined
    ? {}
    : {
        [WORLD_SKY_EDGE_ATTRIBUTE]: skyEdgeAccs.skyEdge,
        ...(skyEdgeAccs.faceSt !== undefined
          ? { [WORLD_FACE_ST_ATTRIBUTE]: skyEdgeAccs.faceSt }
          : {}),
      };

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
  const lightBakeAcc = streams.lightBake
    ? addLightBakeAttribute(writer, streams.lightBake)
    : undefined;
  const skyEdgeAccs = hasSkyEdgeView(streams)
    ? addSkyEdgeAttributes(
        writer,
        streams.positions.length / 3,
        streams.skyAccess,
        streams.skyExposure,
        streams.faceEdge,
        streams.faceSt,
      )
    : undefined;
  return {
    POSITION: attr.position,
    NORMAL: attr.normal,
    ...(attr.tangent !== undefined ? { TANGENT: attr.tangent } : {}),
    ...(attr.uv !== undefined ? { TEXCOORD_0: attr.uv } : {}),
    ...(attr.uv1 !== undefined ? { TEXCOORD_1: attr.uv1 } : {}),
    ...(depthAcc !== undefined ? { _WATER_DEPTH: depthAcc } : {}),
    ...(cascadeAcc !== undefined ? { _WATER_CASCADE: cascadeAcc } : {}),
    ...(lightBakeAcc !== undefined ? { [WORLD_LIGHT_BAKE_ATTRIBUTE]: lightBakeAcc } : {}),
    ...skyEdgeAttributeEntries(skyEdgeAccs),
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
  faceEdge?: ArrayLike<number>,
  faceSt?: ArrayLike<number>,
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
      faceEdge,
      faceSt,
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
  faceEdge?: ArrayLike<number>,
  faceSt?: ArrayLike<number>,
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
    faceEdge,
    faceSt,
  );
};

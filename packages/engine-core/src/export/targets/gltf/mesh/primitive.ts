import type { LinearVertexColors } from '../../../../textures/vertexColor';
import {
  encodeQuantizedUvs,
  normalizePositionsWithBounds,
  quantizeUnitByte,
  type GltfBinaryWriter,
  type PositionBounds,
  type UvTransform,
} from './binary';
import type { GltfPrimitive } from '../contract';
import { computeOrthogonalTangents } from './tangent';
import { optimizeVertexCache, remapVertexAttribute, vertexFetchRemap } from './vertexCache';
import { weldPrimitiveGeometry } from './weld';
import {
  POM_BOUNDS_ATTRIBUTE,
  POM_BOUNDS_LAYOUT,
} from '../../../../../../../packages/library/sdk/spec/surface';
import {
  WORLD_FACE_EDGE,
  WORLD_LIGHT_ST_ATTRIBUTE,
  WORLD_SKY_EDGE_ATTRIBUTE,
} from '../../../../../../../packages/library/sdk/spec/worldManifest';

interface PrimitiveStreams {
  readonly positions: ArrayLike<number>;
  readonly normals: ArrayLike<number>;
  readonly uvs?: ArrayLike<number> | undefined;
  readonly uv1?: ArrayLike<number> | undefined;
  readonly waterDepth?: ArrayLike<number> | undefined;
  readonly waterCascade?: ArrayLike<number> | undefined;
  readonly skyAccess?: ArrayLike<number> | undefined;
  readonly skyExposure?: ArrayLike<number> | undefined;
  readonly pomBounds?: ArrayLike<number> | undefined;
  readonly lightBake?: ArrayLike<number> | undefined;
  readonly faceEdge?: ArrayLike<number> | undefined;
  readonly faceSt?: ArrayLike<number> | undefined;
  readonly joints?: ArrayLike<number> | undefined;
  readonly colors?: ArrayLike<number> | undefined;
  readonly tangents?: ArrayLike<number> | undefined;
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
  pomBounds: remapOptional(streams.pomBounds, vertexCount, remap),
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
      ? weldPrimitiveGeometry(streams)
      : null;
  const resolved: PrimitiveStreams =
    welded && welded.indices.length > 0 && welded.positions !== streams.positions
      ? welded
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
interface VertexColorAttribute {
  readonly COLOR_0?: number;
}

/** The single place a `COLOR_0` attribute is named; accessors carry linear vertex colors. */
const vertexColorAttribute = (accessor: number | undefined): VertexColorAttribute =>
  accessor === undefined ? {} : { COLOR_0: accessor };

const checkedStream = (
  bytes: readonly number[] | undefined,
  vertexCount: number,
  perVertex: number,
  label: string,
): readonly number[] | undefined => {
  if (!bytes || bytes.length === 0) return undefined;
  if (bytes.length !== vertexCount * perVertex) {
    throw new Error(`${label} covers ${bytes.length / perVertex} of ${vertexCount} vertices`);
  }
  return bytes;
};

export const lightBakeStream = (
  bytes: readonly number[] | undefined,
  vertexCount: number,
): readonly number[] | undefined => checkedStream(bytes, vertexCount, 4, WORLD_LIGHT_ST_ATTRIBUTE);

/** The two world attributes occupy independent, tightly packed byte views. */
const addWorldByteAttribute = (
  writer: GltfBinaryWriter,
  bytes: Uint8Array,
  normalized: boolean,
): number => {
  const bufferView = writer.addBufferView(bytes, 34962, WORLD_FACE_EDGE.viewByteStride);
  return (
    writer.state.accessors.push({
      bufferView,
      componentType: 5121,
      ...(normalized ? { normalized: true } : {}),
      count: bytes.length / WORLD_FACE_EDGE.viewByteStride,
      type: 'VEC4',
    }) - 1
  );
};

function addPomBounds(writer: GltfBinaryWriter, values: ArrayLike<number>): number {
  const { byteStride, components, max, ...layout } = POM_BOUNDS_LAYOUT;
  const data = Uint16Array.from(values, (v) => Math.round(v * max));
  const bufferView = writer.addBufferView(new Uint8Array(data.buffer), 34962, byteStride);
  return (
    writer.state.accessors.push({ ...layout, bufferView, count: data.length / components }) - 1
  );
}

const pomAttribute = (writer: GltfBinaryWriter, streams: PrimitiveStreams) =>
  streams.pomBounds ? { [POM_BOUNDS_ATTRIBUTE]: addPomBounds(writer, streams.pomBounds) } : {};

export const faceEdgeStream = (
  bytes: readonly number[] | undefined,
  vertexCount: number,
): readonly number[] | undefined =>
  checkedStream(bytes, vertexCount, 2, `${WORLD_SKY_EDGE_ATTRIBUTE} face-edge stream`);

export const faceStStream = (
  bytes: readonly number[] | undefined,
  vertexCount: number,
): readonly number[] | undefined => checkedStream(bytes, vertexCount, 2, WORLD_LIGHT_ST_ATTRIBUTE);

const skyBytes = (s: PrimitiveStreams): Uint8Array => {
  const stride = WORLD_FACE_EDGE.viewByteStride;
  const sky = new Uint8Array((s.positions.length / 3) * stride);
  for (let i = 0, j = 0; j < sky.length; i++, j += stride) {
    sky[j] = s.skyAccess ? quantizeUnitByte(s.skyAccess[i]!) : 255;
    sky[j + 1] = s.skyExposure ? quantizeUnitByte(s.skyExposure[i]!) : 255;
    sky[j + 2] = s.faceEdge?.[i * 2] ?? 0;
    sky[j + 3] = s.faceEdge?.[i * 2 + 1] ?? 0;
  }
  return sky;
};
const lightBytes = (s: PrimitiveStreams): Uint8Array => {
  const { viewByteStride: stride, tintBits } = WORLD_FACE_EDGE;
  const light = new Uint8Array((s.positions.length / 3) * stride);
  for (let i = 0, j = 0; j < light.length; i++, j += stride) {
    const b = s.lightBake;
    if (b) {
      light[j] = b[j]! | (b[j + 1]! << tintBits) | (b[j + 2]! << (2 * tintBits));
      light[j + 1] = b[j + 3]!;
    }
    light[j + 2] = s.faceSt?.[i * 2] ?? 0;
    light[j + 3] = s.faceSt?.[i * 2 + 1] ?? 0;
  }
  return light;
};
const addWorldAttributes = (
  writer: GltfBinaryWriter,
  s: PrimitiveStreams,
): Partial<GltfPrimitive['attributes']> => ({
  ...(s.lightBake || s.faceSt
    ? { [WORLD_LIGHT_ST_ATTRIBUTE]: addWorldByteAttribute(writer, lightBytes(s), false) }
    : {}),
  ...(hasSkyEdgeView(s)
    ? { [WORLD_SKY_EDGE_ATTRIBUTE]: addWorldByteAttribute(writer, skyBytes(s), true) }
    : {}),
});
type WaterMotion = (
  x: number,
  y: number,
  z: number,
  packed: number,
) => readonly [number, number, number];
const waterMotionAttribute = (
  writer: GltfBinaryWriter,
  streams: PrimitiveStreams,
  sample?: WaterMotion,
) => {
  const depth = streams.waterDepth;
  if (!sample || !depth) return {};
  const p = streams.positions;
  const out = new Float32Array(depth.length * 3);
  for (let i = 0; i < depth.length; i++) {
    const j = i * 3;
    out.set(sample(p[j]!, p[j + 1]!, p[j + 2]!, Math.fround(depth[i]!)), j);
  }
  return { _WATER_MOTION: writer.addFloatAccessor(out, 3, false, 34962) };
};
const buildPrimitiveAttributes = (
  writer: GltfBinaryWriter,
  streams: PrimitiveStreams,
  motion?: WaterMotion,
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
    !streams.waterDepth,
  );
  const depthAcc = streams.waterDepth
    ? writer.addFloatAccessor(streams.waterDepth, 1, false, 34962)
    : undefined;
  const cascadeAcc = streams.waterCascade
    ? writer.addFloatAccessor(streams.waterCascade, 3, false, 34962)
    : undefined;
  return {
    POSITION: attr.position,
    NORMAL: attr.normal,
    ...(attr.tangent !== undefined ? { TANGENT: attr.tangent } : {}),
    ...(attr.uv !== undefined ? { TEXCOORD_0: attr.uv } : {}),
    ...(attr.uv1 !== undefined ? { TEXCOORD_1: attr.uv1 } : {}),
    ...(depthAcc !== undefined ? { _WATER_DEPTH: depthAcc } : {}),
    ...(cascadeAcc !== undefined ? { _WATER_CASCADE: cascadeAcc } : {}),
    ...waterMotionAttribute(writer, streams, motion),
    ...pomAttribute(writer, streams),
    ...addWorldAttributes(writer, streams),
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
  faceEdge?: ArrayLike<number>,
  faceSt?: ArrayLike<number>,
  motion?: WaterMotion,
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
    attributes: buildPrimitiveAttributes(writer, streams, motion),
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
    pomBounds,
    faceEdge,
    faceSt,
  );
};

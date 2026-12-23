import type { LinearVertexColors } from '../../../../textures/vertexColor';
import {
  classifyUvEncoding,
  computeUvTransform,
  normalizePositionsWithBounds,
  normalizeUvsWithTransform,
  quantizeUnitByte,
  type GltfBinaryWriter,
  type PositionBounds,
  type UvEncoding,
  type UvTransform,
} from './binary';
import type { GltfPrimitive } from '../contract';
import { computeOrthogonalTangents } from './tangent';
import { optimizeVertexCache, remapVertexAttribute, vertexFetchRemap } from './vertexCache';
import { weldPrimitiveGeometry } from './weld';
import {
  POM_BOUNDS_ATTRIBUTE,
  POM_BOUNDS_LAYOUT,
  POM_BOUNDS_REPEAT_LAYOUT,
} from '../../../../../../../packages/library/sdk/spec/surface';
import {
  WORLD_FACE_EDGE,
  WORLD_LAMP_ATTRIBUTES,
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
  readonly lamps?: ArrayLike<number> | undefined;
  readonly faceEdge?: ArrayLike<number> | undefined;
  readonly faceSt?: ArrayLike<number> | undefined;
  readonly joints?: ArrayLike<number> | undefined;
  readonly colors?: ArrayLike<number> | undefined;
  readonly tangents?: ArrayLike<number> | undefined;
  readonly indices: ArrayLike<number>;
}

type OptionalPrimitiveStreamKey = Exclude<
  keyof PrimitiveStreams,
  'positions' | 'normals' | 'indices'
>;

const OPTIONAL_STREAM_KEYS: readonly OptionalPrimitiveStreamKey[] = [
  'uvs',
  'uv1',
  'waterDepth',
  'waterCascade',
  'skyAccess',
  'skyExposure',
  'pomBounds',
  'lightBake',
  'lamps',
  'faceEdge',
  'faceSt',
  'joints',
  'colors',
  'tangents',
];

const remapStreams = (
  streams: PrimitiveStreams,
  vertexCount: number,
  remap: Uint32Array,
  indices: Uint32Array,
): PrimitiveStreams => {
  const optional: Partial<Record<OptionalPrimitiveStreamKey, number[]>> = {};
  for (const key of OPTIONAL_STREAM_KEYS) {
    const values = streams[key];
    if (values !== undefined) {
      optional[key] = remapVertexAttribute(values, values.length / vertexCount, remap);
    }
  }
  return {
    positions: remapVertexAttribute(streams.positions, 3, remap),
    normals: remapVertexAttribute(streams.normals, 3, remap),
    ...optional,
    indices,
  };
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
  const hasSeparateViews = Boolean(
    resolved.waterDepth ||
    resolved.waterCascade ||
    resolved.skyAccess ||
    resolved.skyExposure ||
    resolved.faceEdge ||
    resolved.faceSt ||
    resolved.lamps,
  );
  const vertexCount = resolved.positions.length / 3;
  if (!deferVertexCache && !(reusedInput && resolved.indices.length < 6)) {
    const order = optimizeVertexCache(resolved.indices, vertexCount);
    return order.remap === null
      ? { ...resolved, indices: order.indices }
      : remapStreams(resolved, vertexCount, order.remap, order.indices);
  }
  if (!deferVertexCache || (reusedInput && hasSeparateViews)) {
    const remap =
      vertexCount && resolved.indices.length
        ? vertexFetchRemap(resolved.indices, vertexCount)
        : null;
    if (remap) {
      return remapStreams(
        resolved,
        vertexCount,
        remap,
        Uint32Array.from(resolved.indices, (idx) => remap[idx]!),
      );
    }
  }
  return resolved;
};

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

export const faceEdgeStream = (
  bytes: readonly number[] | undefined,
  vertexCount: number,
): readonly number[] | undefined =>
  checkedStream(bytes, vertexCount, 2, `${WORLD_SKY_EDGE_ATTRIBUTE} face-edge stream`);

export const faceStStream = (
  bytes: readonly number[] | undefined,
  vertexCount: number,
): readonly number[] | undefined => checkedStream(bytes, vertexCount, 2, WORLD_LIGHT_ST_ATTRIBUTE);

type WaterMotion = (
  x: number,
  y: number,
  z: number,
  packed: number,
) => readonly [number, number, number];

/** Bounds of faces that repeat their tile count whole tiles, so they stay floats. */
const addPomBounds = (writer: GltfBinaryWriter, bounds: ArrayLike<number>): number => {
  const repeating = writer.repeatingBounds;
  const layout = repeating ? POM_BOUNDS_REPEAT_LAYOUT : POM_BOUNDS_LAYOUT;
  const { byteStride, type, componentType, normalized } = layout;
  const data = repeating
    ? Float32Array.from(bounds)
    : Uint16Array.from(bounds, (v) => Math.round(v * POM_BOUNDS_LAYOUT.max));
  return writer.addPackedAccessor(new Uint8Array(data.buffer), type, componentType, {
    normalized,
    target: 34962,
    byteStride,
  });
};

/** `_LAMP_n` for the halves of the pairs that hold any light. */
const addLampAttributes = (
  writer: GltfBinaryWriter,
  out: GltfPrimitive['attributes'],
  pairs: ArrayLike<number> = [],
): void => {
  const width = 4 * WORLD_LAMP_ATTRIBUTES.length;
  for (const [half, name] of WORLD_LAMP_ATTRIBUTES.entries()) {
    const data = Uint8Array.from(
      { length: (pairs.length / width) * 4 },
      (_, i) => pairs[Math.floor(i / 4) * width + 4 * half + (i % 4)]!,
    );
    if (data.every((byte) => byte === 0)) continue;
    const view = { normalized: false, target: 34962 as const, byteStride: 4 };
    out[name] = writer.addPackedAccessor(data, 'VEC4', 5121, view);
  }
};

const buildPrimitiveAttributes = (
  writer: GltfBinaryWriter,
  s: PrimitiveStreams,
  motion?: WaterMotion,
  uvScale = 1,
  uvEncoding?: UvEncoding,
): GltfPrimitive['attributes'] => {
  const attr = writer.addInterleavedVertexAccessors(
    s.positions,
    s.normals,
    s.uvs,
    s.joints,
    s.colors,
    s.tangents,
    true,
    s.uv1,
    !s.waterDepth,
    uvScale,
    uvEncoding,
  );
  const out: GltfPrimitive['attributes'] = {
    POSITION: attr.position,
    NORMAL: attr.normal,
    ...(attr.tangent !== undefined ? { TANGENT: attr.tangent } : {}),
    ...(attr.uv !== undefined ? { TEXCOORD_0: attr.uv } : {}),
    ...(attr.uv1 !== undefined ? { TEXCOORD_1: attr.uv1 } : {}),
    ...(s.waterDepth
      ? { _WATER_DEPTH: writer.addFloatAccessor(s.waterDepth, 1, false, 34962) }
      : {}),
    ...(s.waterCascade
      ? { _WATER_CASCADE: writer.addFloatAccessor(s.waterCascade, 3, false, 34962) }
      : {}),
    ...(attr.color !== undefined ? { COLOR_0: attr.color } : {}),
    ...(attr.joints !== undefined && attr.weights !== undefined
      ? { JOINTS_0: attr.joints, WEIGHTS_0: attr.weights }
      : {}),
  };
  if (motion && s.waterDepth) {
    const p = s.positions;
    const motionOut = new Float32Array(s.waterDepth.length * 3);
    for (let i = 0; i < s.waterDepth.length; i += 1) {
      const j = i * 3;
      motionOut.set(motion(p[j]!, p[j + 1]!, p[j + 2]!, Math.fround(s.waterDepth[i]!)), j);
    }
    out._WATER_MOTION = writer.addFloatAccessor(motionOut, 3, false, 34962);
  }
  if (s.pomBounds) out[POM_BOUNDS_ATTRIBUTE] = addPomBounds(writer, s.pomBounds);
  const { viewByteStride: stride, tintBits } = WORLD_FACE_EDGE;
  const vCount = s.positions.length / 3;
  if (s.lightBake || s.faceSt) {
    const light = new Uint8Array(vCount * stride);
    for (let i = 0, j = 0; j < light.length; i += 1, j += stride) {
      const b = s.lightBake;
      if (b) {
        light[j] = b[j]! | (b[j + 1]! << tintBits) | (b[j + 2]! << (2 * tintBits));
        light[j + 1] = b[j + 3]!;
      }
      light[j + 2] = s.faceSt?.[i * 2] ?? 0;
      light[j + 3] = s.faceSt?.[i * 2 + 1] ?? 0;
    }
    out[WORLD_LIGHT_ST_ATTRIBUTE] = writer.addPackedAccessor(light, 'VEC4', 5121, {
      normalized: false,
      target: 34962,
      byteStride: stride,
    });
  }
  addLampAttributes(writer, out, s.lamps);
  if (s.skyAccess || s.skyExposure || s.faceEdge || s.faceSt) {
    const sky = new Uint8Array(vCount * stride);
    for (let i = 0, j = 0; j < sky.length; i += 1, j += stride) {
      sky[j] = s.skyAccess ? quantizeUnitByte(s.skyAccess[i]!) : 255;
      sky[j + 1] = s.skyExposure ? quantizeUnitByte(s.skyExposure[i]!) : 255;
      sky[j + 2] = s.faceEdge?.[i * 2] ?? 0;
      sky[j + 3] = s.faceEdge?.[i * 2 + 1] ?? 0;
    }
    out[WORLD_SKY_EDGE_ATTRIBUTE] = writer.addPackedAccessor(sky, 'VEC4', 5121, {
      normalized: true,
      target: 34962,
      byteStride: stride,
    });
  }
  return out;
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
  uvScale = 1,
  uvEncoding?: UvEncoding,
  lamps?: ArrayLike<number>,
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
      lamps,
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
    attributes: buildPrimitiveAttributes(writer, streams, motion, uvScale, uvEncoding),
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
  uvScale = 1,
  lamps?: ArrayLike<number>,
): GltfPrimitive => {
  const qPositions = normalizePositionsWithBounds(positions, bounds);
  const cls = uvs !== undefined ? classifyUvEncoding(uvs, uvScale) : undefined;
  const uvTransform = cls?.encoding === 'float' ? computeUvTransform(uvs!) : undefined;
  const matIdx = resolveMaterial(uvTransform);
  let [uvData, packScale] = [uvs, uvScale];
  const uvEncoding = uvTransform ? undefined : cls?.encoding;
  if (uvTransform) {
    [uvData, packScale] = [normalizeUvsWithTransform(uvs!, uvTransform), 1];
  } else if (uvs !== undefined && uvScale !== 1 && !cls!.exact) {
    const rounded = new Uint16Array(uvs.length);
    for (let i = 0; i < uvs.length; i += 1) rounded[i] = Math.round(uvs[i]! * uvScale);
    [uvData, packScale] = [rounded, 1];
  }
  const tangents =
    includeTangents?.(matIdx) && uvs !== undefined && indices.length >= 3
      ? computeOrthogonalTangents(positions, normals, uvs, indices)
      : undefined;
  return compileGltfPrimitive(
    writer,
    qPositions,
    normals,
    uvData,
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
    undefined,
    packScale,
    uvEncoding,
    lamps,
  );
};

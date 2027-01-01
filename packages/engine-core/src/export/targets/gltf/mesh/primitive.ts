import type { LinearVertexColors } from '../../../../textures/vertexColor';
import { CHANNEL_ENTRY_ATTRIBUTE } from '../../../../../../library/sdk/spec/channels';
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
import { TRIANGLE_OWNERS, type TriangleOwners, type GltfPrimitive } from '../contract';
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
  WORLD_LIGHT_ST_ATTRIBUTE,
  WORLD_SKY_EDGE_ATTRIBUTE,
} from '../../../../../../../packages/library/sdk/spec/lightBake';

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
  readonly entries?: ArrayLike<number> | undefined;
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
  'faceEdge',
  'faceSt',
  'entries',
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
  owners?: TriangleOwners,
): PrimitiveStreams => {
  if (owners && !deferVertexCache)
    throw new Error('Regional ownership requires deferred vertex ordering');
  const welded =
    streams.positions.length >= 9 && streams.indices.length >= 3 && streams.indices.length % 3 === 0
      ? weldPrimitiveGeometry(streams, owners)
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
    resolved.faceSt,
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

const addChannelEntries = (
  writer: GltfBinaryWriter,
  out: GltfPrimitive['attributes'],
  entries: ArrayLike<number> | undefined,
  vCount: number,
): void => {
  if (!entries) return;
  const bytes = new Uint8Array(vCount * 4);
  for (let i = 0; i < vCount; i += 1) bytes[4 * i] = entries[i]!;
  out[CHANNEL_ENTRY_ATTRIBUTE] = writer.addPackedAccessor(bytes, 'VEC4', 5121, {
    normalized: false,
    target: 34962,
    byteStride: 4,
  });
};

const buildPrimitiveAttributes = (
  writer: GltfBinaryWriter,
  s: PrimitiveStreams,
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
  if (s.pomBounds) out[POM_BOUNDS_ATTRIBUTE] = addPomBounds(writer, s.pomBounds);
  const { viewByteStride: stride, tintBits } = WORLD_FACE_EDGE;
  const vCount = s.positions.length / 3;
  addChannelEntries(writer, out, s.entries, vCount);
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
  elements:
    | ArrayLike<number>
    | {
        indices: ArrayLike<number>;
        owners?: TriangleOwners;
        entries?: ArrayLike<number>;
      },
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
  uvScale = 1,
  uvEncoding?: UvEncoding,
): GltfPrimitive => {
  const { indices, owners, entries } =
    'indices' in elements ? elements : { indices: elements, owners: undefined, entries: undefined };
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
      entries,
      colors: colors?.values,
      tangents,
      indices,
    },
    writer.deferVertexCache,
    owners,
  );
  return {
    ...(owners ? { [TRIANGLE_OWNERS]: owners } : {}),
    attributes: buildPrimitiveAttributes(writer, streams, uvScale, uvEncoding),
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
  water?: { readonly depth?: ArrayLike<number>; readonly cascade?: ArrayLike<number> },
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
    water?.depth,
    water?.cascade,
    skyAccess,
    skyExposure,
    lightBake,
    pomBounds,
    faceEdge,
    faceSt,
    packScale,
    uvEncoding,
  );
};

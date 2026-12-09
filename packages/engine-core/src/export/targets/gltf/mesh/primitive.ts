import { align4 } from '@ashfox/internal-contracts';
import type { LinearVertexColors } from '../../../../textures/vertexColor';
import type { GltfBinaryWriter } from './binary';
import type { GltfAccessor, GltfBufferView, GltfDocument, GltfPrimitive } from '../contract';
import { computeOrthogonalTangents } from './tangent';
import { optimizeVertexCache, remapVertexAttribute, vertexFetchRemap } from './vertexCache';
import {
  encodeQuantizedUvs,
  normalizePositionsWithBounds,
  type PositionBounds,
  type UvTransform,
} from './vertexLayout';
import { weldPrimitiveGeometry } from './weld';

interface PrimitiveStreams {
  readonly positions: ArrayLike<number>;
  readonly normals: ArrayLike<number>;
  readonly uvs: ArrayLike<number> | undefined;
  readonly uv1?: ArrayLike<number> | undefined;
  readonly waterDepth?: ArrayLike<number> | undefined;
  readonly waterCascade?: ArrayLike<number> | undefined;
  readonly skyAccess?: ArrayLike<number> | undefined;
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

const hasSeparateAttributeViews = (streams: PrimitiveStreams): boolean =>
  streams.waterDepth !== undefined ||
  streams.waterCascade !== undefined ||
  streams.skyAccess !== undefined;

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
    ? addFloatAttribute(writer, streams.skyAccess, 'SCALAR')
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
  );
};

const isPoolableBufferView = (
  view: GltfBufferView,
  index: number,
  excludedViews: ReadonlySet<number>,
): boolean =>
  view.buffer === 0 &&
  view.target === undefined &&
  view.byteStride === undefined &&
  view.extensions === undefined &&
  view.byteLength > 0 &&
  !excludedViews.has(index);

const buildPooledBytes = (
  views: readonly GltfBufferView[],
  poolable: readonly number[],
  binary: Uint8Array,
): { readonly bytes: Uint8Array; readonly subOffsets: ReadonlyMap<number, number> } => {
  const subOffsets = new Map<number, number>();
  let total = 0;
  for (const idx of poolable) {
    total = align4(total);
    subOffsets.set(idx, total);
    total += views[idx]!.byteLength;
  }
  const bytes = new Uint8Array(total);
  for (const idx of poolable) {
    const v = views[idx]!;
    const start = v.byteOffset ?? 0;
    bytes.set(binary.subarray(start, start + v.byteLength), subOffsets.get(idx)!);
  }
  return { bytes, subOffsets };
};

const remapNonPooledView = (
  view: GltfBufferView,
  binary: Uint8Array,
  pushChunk: (data: Uint8Array) => number,
): GltfBufferView => {
  const meshopt = view.extensions?.EXT_meshopt_compression;
  if (meshopt && meshopt.buffer === 0) {
    const offset = pushChunk(
      binary.subarray(meshopt.byteOffset, meshopt.byteOffset + meshopt.byteLength),
    );
    return { ...view, extensions: { EXT_meshopt_compression: { ...meshopt, byteOffset: offset } } };
  }
  if (view.buffer !== 0) return view;
  const start = view.byteOffset ?? 0;
  const offset = pushChunk(binary.subarray(start, start + view.byteLength));
  return { ...view, byteOffset: offset };
};

const remapAccessors = (
  accessors: readonly GltfAccessor[],
  subOffsets: ReadonlyMap<number, number>,
  viewRemap: ReadonlyMap<number, number>,
  pooledViewIdx: number,
): GltfAccessor[] =>
  accessors.map((acc) => {
    const sub = subOffsets.get(acc.bufferView);
    return sub !== undefined
      ? { ...acc, bufferView: pooledViewIdx, byteOffset: (acc.byteOffset ?? 0) + sub }
      : { ...acc, bufferView: viewRemap.get(acc.bufferView)! };
  });

const compactPooledViews = (
  views: readonly GltfBufferView[],
  poolSet: ReadonlySet<number>,
  pooledBytes: Uint8Array,
  binary: Uint8Array,
) => {
  const chunks: { readonly offset: number; readonly data: Uint8Array }[] = [];
  const nextViews: GltfBufferView[] = [];
  const viewRemap = new Map<number, number>();
  let cursor = 0;
  const pushChunk = (data: Uint8Array): number => {
    const offset = align4(cursor);
    if (data.byteLength > 0) chunks.push({ offset, data });
    cursor = offset + data.byteLength;
    return offset;
  };
  views.forEach((v, i) => {
    if (poolSet.has(i)) return;
    viewRemap.set(i, nextViews.length);
    nextViews.push(remapNonPooledView(v, binary, pushChunk));
  });
  const pooledViewIdx = nextViews.length;
  const pooledOffset = pushChunk(pooledBytes);
  nextViews.push({ buffer: 0, byteOffset: pooledOffset, byteLength: pooledBytes.byteLength });
  const nextBinary = new Uint8Array(cursor);
  for (const c of chunks) nextBinary.set(c.data, c.offset);
  return { nextViews, nextBinary, viewRemap, pooledViewIdx };
};

const excludedBufferViews = (
  document: GltfDocument,
  accessors: readonly GltfAccessor[],
): ReadonlySet<number> => {
  const excluded = new Set(
    (document.images ?? []).flatMap((im) => ('bufferView' in im ? [im.bufferView] : [])),
  );
  for (const skin of document.skins ?? []) {
    if (skin.inverseBindMatrices === undefined) continue;
    const bv = accessors[skin.inverseBindMatrices]?.bufferView;
    if (bv !== undefined) excluded.add(bv);
  }
  return excluded;
};

export const poolUncompressedBufferViews = (
  document: GltfDocument,
  binary: Uint8Array,
): { readonly document: GltfDocument; readonly binary: Uint8Array } => {
  const views = document.bufferViews;
  const accessors = document.accessors;
  if (!views || !accessors || views.length < 2) return { document, binary };
  const excluded = excludedBufferViews(document, accessors);
  const poolable = views.flatMap((v, i) => (isPoolableBufferView(v, i, excluded) ? [i] : []));
  if (poolable.length < 2) return { document, binary };

  const pooled = buildPooledBytes(views, poolable, binary);
  const compacted = compactPooledViews(views, new Set(poolable), pooled.bytes, binary);
  const nextImages = document.images?.map((im) =>
    'bufferView' in im ? { ...im, bufferView: compacted.viewRemap.get(im.bufferView)! } : im,
  );
  return {
    binary: compacted.nextBinary,
    document: {
      ...document,
      buffers: document.buffers?.map((b, i) =>
        i === 0 ? { ...b, byteLength: compacted.nextBinary.byteLength } : b,
      ),
      bufferViews: compacted.nextViews,
      accessors: remapAccessors(
        accessors,
        pooled.subOffsets,
        compacted.viewRemap,
        compacted.pooledViewIdx,
      ),
      ...(nextImages ? { images: nextImages } : {}),
    },
  };
};

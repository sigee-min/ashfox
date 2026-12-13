import { FNV1A_OFFSET, FNV1A_PRIME, nextPow2 } from '@ashfox/internal-contracts';
import { quantizeUnitByte } from './unitByte';

export interface WeldMeshInput {
  readonly positions: ArrayLike<number>;
  readonly normals: ArrayLike<number>;
  readonly uvs?: ArrayLike<number>;
  readonly uv1?: ArrayLike<number>;
  readonly waterDepth?: ArrayLike<number>;
  readonly waterCascade?: ArrayLike<number>;
  readonly skyAccess?: ArrayLike<number>;
  readonly skyExposure?: ArrayLike<number>;
  /** `_LIGHT_ST` bytes (`0..255`, 4 per vertex), derived from position and normal; does not change the weld key. */
  readonly lightBake?: ArrayLike<number>;
  readonly pomBounds?: ArrayLike<number>;
  /** `_FACE_EDGE` bytes (`0..255`, 2 per vertex); distinct edge metadata must not weld together. */
  readonly faceEdge?: ArrayLike<number>;
  /** `_LIGHT_ST.zw` bytes (`1..255`, 2 per vertex); distinct quad extents must not weld together. */
  readonly faceSt?: ArrayLike<number>;
  readonly colors?: ArrayLike<number>;
  readonly tangents?: ArrayLike<number>;
  readonly joints?: ArrayLike<number>;
  readonly weights?: ArrayLike<number>;
  readonly indices: ArrayLike<number>;
}

interface WeldPrimitiveInput extends WeldMeshInput {
  readonly material?: number;
  readonly sourceNodeId?: string;
}

interface WeldedMeshResult extends WeldMeshInput {
  readonly vertexCountBefore: number;
  readonly vertexCountAfter: number;
  readonly triangleCountBefore: number;
  readonly triangleCountAfter: number;
  readonly removedDegenerateTriangles: number;
}

interface WeldedPrimitiveResult extends WeldedMeshResult {
  readonly material?: number;
  readonly sourceNodeId?: string;
}

interface AttributeLayout {
  readonly vertexCount: number;
  readonly colorStride: 0 | 3 | 4;
  readonly jointStride: 0 | 1 | 4;
  readonly hasUvs: boolean;
  readonly hasTangents: boolean;
  readonly hasWeights: boolean;
}

const HASH_F64 = new Float64Array(1);
const HASH_U32 = new Uint32Array(HASH_F64.buffer);

// Mix each component cheaply, then avalanche once before masking the bucket index.
// Collisions still go through the complete vertex comparison.
const mixWord = (h: number, word: number): number =>
  Math.imul(((h << 13) | (h >>> 19)) ^ word, FNV1A_PRIME);

const finalizeHash = (h: number): number => {
  let x = h;
  x ^= x >>> 16;
  x = Math.imul(x, 0x85ebca6b) >>> 0;
  x ^= x >>> 13;
  x = Math.imul(x, 0xc2b2ae35) >>> 0;
  return (x ^ (x >>> 16)) >>> 0;
};

const hashFloat = (h: number, value: number): number => {
  if (Number.isNaN(value)) return mixWord(h, 0x7fc00000);
  HASH_F64[0] = value === 0 ? 0 : value;
  return mixWord(mixWord(h, HASH_U32[0]!), HASH_U32[1]!);
};

const hashSlice = (h: number, values: ArrayLike<number>, base: number, stride: number): number => {
  let acc = h;
  for (let i = 0; i < stride; i += 1) {
    acc = hashFloat(acc, values[base + i]!);
  }
  return acc;
};

const resolveColorStride = (
  colors: ArrayLike<number> | undefined,
  vertexCount: number,
): 0 | 3 | 4 => {
  if (colors === undefined) return 0;
  if (colors.length === vertexCount * 4) return 4;
  if (colors.length === vertexCount * 3) return 3;
  throw new Error('WeldMeshInput colors must match VEC3 or VEC4 vertex count.');
};

const resolveJointStride = (
  joints: ArrayLike<number> | undefined,
  vertexCount: number,
): 0 | 1 | 4 => {
  if (joints === undefined) return 0;
  if (joints.length === vertexCount * 4) return 4;
  if (joints.length === vertexCount) return 1;
  throw new Error('WeldMeshInput joints must match scalar or VEC4 vertex count.');
};

const checkAttrLen = (
  arr: ArrayLike<number> | undefined,
  expected: number,
  message: string,
): void => {
  if (arr !== undefined && arr.length !== expected) throw new Error(message);
};

const resolveAttributeLayout = (input: WeldMeshInput): AttributeLayout => {
  if (input.positions.length % 3 !== 0 || input.normals.length !== input.positions.length) {
    throw new Error('WeldMeshInput positions and normals must be matching VEC3 arrays.');
  }
  if (input.indices.length % 3 !== 0) {
    throw new Error('WeldMeshInput indices must form complete triangles.');
  }
  const n = input.positions.length / 3;
  const checks: readonly (readonly [ArrayLike<number> | undefined, number, string])[] = [
    [input.uvs, n * 2, 'WeldMeshInput uvs must match VEC2 vertex count.'],
    [input.uv1, n * 2, 'WeldMeshInput uv1 must match VEC2 vertex count.'],
    [input.waterDepth, n, 'WeldMeshInput waterDepth must match SCALAR vertex count.'],
    [input.waterCascade, n * 3, 'WeldMeshInput waterCascade must match VEC3 vertex count.'],
    [input.skyAccess, n, 'WeldMeshInput skyAccess must match SCALAR vertex count.'],
    [input.skyExposure, n, 'WeldMeshInput skyExposure must match SCALAR vertex count.'],
    [input.pomBounds, n * 4, 'WeldMeshInput pomBounds must match VEC4 vertex count.'],
    [input.lightBake, n * 4, 'WeldMeshInput lightBake must match VEC4 vertex count.'],
    [input.faceEdge, n * 2, 'WeldMeshInput faceEdge must match VEC2 vertex count.'],
    [input.faceSt, n * 2, 'WeldMeshInput faceSt must match VEC2 vertex count.'],
    [input.tangents, n * 4, 'WeldMeshInput tangents must match VEC4 vertex count.'],
    [input.weights, n * 4, 'WeldMeshInput weights must match VEC4 vertex count.'],
  ];
  for (const [arr, expected, msg] of checks) checkAttrLen(arr, expected, msg);
  return {
    vertexCount: n,
    colorStride: resolveColorStride(input.colors, n),
    jointStride: resolveJointStride(input.joints, n),
    hasUvs: input.uvs !== undefined,
    hasTangents: input.tangents !== undefined,
    hasWeights: input.weights !== undefined,
  };
};

const hashBytePair = (h: number, arr: ArrayLike<number> | undefined, v: number): number =>
  arr ? mixWord(h, (arr[v * 2]! & 0xff) | ((arr[v * 2 + 1]! & 0xff) << 8)) : h;

const hashSkyAndFaceAttrs = (h: number, input: WeldMeshInput, v: number): number => {
  let acc = input.skyAccess ? mixWord(h, quantizeUnitByte(input.skyAccess[v]!)) : h;
  if (input.skyExposure) acc = mixWord(acc, quantizeUnitByte(input.skyExposure[v]!));
  return hashBytePair(hashBytePair(acc, input.faceEdge, v), input.faceSt, v);
};

const hashVertex = (input: WeldMeshInput, layout: AttributeLayout, v: number): number => {
  let h: number = FNV1A_OFFSET;
  h = hashSlice(h, input.positions, v * 3, 3);
  h = hashSlice(h, input.normals, v * 3, 3);
  if (input.pomBounds) h = hashSlice(h, input.pomBounds, v * 4, 4);
  if (input.uvs) h = hashSlice(h, input.uvs, v * 2, 2);
  if (input.uv1) h = hashSlice(h, input.uv1, v * 2, 2);
  if (input.waterDepth) h = hashFloat(h, input.waterDepth[v]!);
  if (input.waterCascade) h = hashSlice(h, input.waterCascade, v * 3, 3);
  h = hashSkyAndFaceAttrs(h, input, v);
  if (input.colors && layout.colorStride > 0) {
    h = hashSlice(h, input.colors, v * layout.colorStride, layout.colorStride);
  }
  if (input.tangents) {
    const tBase = v * 4;
    h = hashSlice(h, input.tangents, tBase, 3);
    h = hashFloat(h, input.tangents[tBase + 3]!);
  }
  if (input.joints && layout.jointStride > 0) {
    const jBase = v * layout.jointStride;
    for (let i = 0; i < layout.jointStride; i += 1) h = mixWord(h, input.joints[jBase + i]! >>> 0);
  }
  if (input.weights) h = hashSlice(h, input.weights, v * 4, 4);
  return finalizeHash(h);
};

const floatEq = (a: number, b: number): boolean => {
  return a === b || (Number.isNaN(a) && Number.isNaN(b));
};

const sliceEq = (arr: ArrayLike<number>, baseA: number, baseB: number, stride: number): boolean => {
  for (let i = 0; i < stride; i += 1) {
    if (!floatEq(arr[baseA + i]!, arr[baseB + i]!)) return false;
  }
  return true;
};

const tangentAndSkinEqual = (
  input: WeldMeshInput,
  layout: AttributeLayout,
  a: number,
  b: number,
): boolean => {
  if (input.tangents) {
    if (!sliceEq(input.tangents, a * 4, b * 4, 3)) return false;
    if (!floatEq(input.tangents[a * 4 + 3]!, input.tangents[b * 4 + 3]!)) return false;
  }
  if (input.joints && layout.jointStride > 0) {
    const js = layout.jointStride;
    if (!sliceEq(input.joints, a * js, b * js, js)) return false;
  }
  return !input.weights || sliceEq(input.weights, a * 4, b * 4, 4);
};

const optionalSliceEq = (
  arr: ArrayLike<number> | undefined,
  a: number,
  b: number,
  stride: number,
): boolean => !arr || sliceEq(arr, a * stride, b * stride, stride);

/** Unit-byte streams compare at their encoded `0..255` level, matching the glTF accessor. */
const unitByteEq = (arr: ArrayLike<number> | undefined, a: number, b: number): boolean =>
  !arr || quantizeUnitByte(arr[a]!) === quantizeUnitByte(arr[b]!);

const verticesEqual = (
  input: WeldMeshInput,
  layout: AttributeLayout,
  a: number,
  b: number,
): boolean =>
  sliceEq(input.positions, a * 3, b * 3, 3) &&
  sliceEq(input.normals, a * 3, b * 3, 3) &&
  optionalSliceEq(input.pomBounds, a, b, 4) &&
  optionalSliceEq(input.uvs, a, b, 2) &&
  optionalSliceEq(input.uv1, a, b, 2) &&
  optionalSliceEq(input.waterDepth, a, b, 1) &&
  optionalSliceEq(input.waterCascade, a, b, 3) &&
  unitByteEq(input.skyAccess, a, b) &&
  unitByteEq(input.skyExposure, a, b) &&
  optionalSliceEq(input.faceEdge, a, b, 2) &&
  optionalSliceEq(input.faceSt, a, b, 2) &&
  (layout.colorStride === 0 || optionalSliceEq(input.colors, a, b, layout.colorStride)) &&
  tangentAndSkinEqual(input, layout, a, b);

const findDuplicateVertex = (
  input: WeldMeshInput,
  layout: AttributeLayout,
  buckets: Int32Array,
  next: Int32Array,
  slot: number,
  v: number,
): number => {
  let cur = buckets[slot]!;
  while (cur !== -1) {
    if (verticesEqual(input, layout, cur, v)) return cur;
    cur = next[cur]!;
  }
  return -1;
};

const createIdentityCanon = (n: number, count: number): Uint32Array => {
  const canon = new Uint32Array(n);
  for (let i = 0; i < count; i += 1) canon[i] = i;
  return canon;
};

const deduplicateVertices = (input: WeldMeshInput, layout: AttributeLayout): Uint32Array | null => {
  const n = layout.vertexCount;
  const bucketCount = nextPow2(n * 2, 16);
  const mask = bucketCount - 1;
  const buckets = new Int32Array(bucketCount).fill(-1);
  const next = new Int32Array(n);
  let canon: Uint32Array | null = null;
  for (let v = 0; v < n; v += 1) {
    const slot = hashVertex(input, layout, v) & mask;
    const match = findDuplicateVertex(input, layout, buckets, next, slot, v);
    if (match !== -1) {
      canon ??= createIdentityCanon(n, v);
      canon[v] = match;
    } else {
      if (canon !== null) canon[v] = v;
      next[v] = buckets[slot]!;
      buckets[slot] = v;
    }
  }
  return canon;
};

const isOutOfBounds = (index: number, vertexCount: number): boolean =>
  !Number.isInteger(index) || index < 0 || index >= vertexCount;

const assertTriangleInBounds = (a: number, b: number, c: number, vertexCount: number): void => {
  if (
    isOutOfBounds(a, vertexCount) ||
    isOutOfBounds(b, vertexCount) ||
    isOutOfBounds(c, vertexCount)
  ) {
    throw new Error('WeldMeshInput triangle index out of vertex bounds.');
  }
};

const resolveCanon = (canon: Uint32Array | null, index: number): number =>
  canon === null ? index : canon[index]!;

const markSeen = (seen: Uint8Array, index: number): number => {
  if (seen[index] !== 0) return 0;
  seen[index] = 1;
  return 1;
};

const isUnchangedUniqueMesh = (indices: ArrayLike<number>, vertexCount: number): boolean => {
  const seen = new Uint8Array(vertexCount);
  let referencedCount = 0;
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i]!;
    const b = indices[i + 1]!;
    const c = indices[i + 2]!;
    assertTriangleInBounds(a, b, c, vertexCount);
    if (a === b || b === c || c === a) return false;
    referencedCount += markSeen(seen, a) + markSeen(seen, b) + markSeen(seen, c);
  }
  return referencedCount === vertexCount;
};

const compactTrianglesAndVertices = (
  indices: ArrayLike<number>,
  vertexCount: number,
  canon: Uint32Array | null,
) => {
  const remap = new Int32Array(vertexCount).fill(-1);
  const order = new Uint32Array(vertexCount);
  const outIndices32 = new Uint32Array(indices.length);
  let outVerts = 0;
  let outIdxCount = 0;
  let removedDegenerateTriangles = 0;
  const mapVert = (orig: number): number => {
    const c = resolveCanon(canon, orig);
    let mapped = remap[c]!;
    if (mapped === -1) {
      mapped = outVerts;
      remap[c] = mapped;
      order[outVerts] = c;
      outVerts += 1;
    }
    return mapped;
  };
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i]!;
    const b = indices[i + 1]!;
    const c = indices[i + 2]!;
    assertTriangleInBounds(a, b, c, vertexCount);
    const ca = resolveCanon(canon, a);
    const cb = resolveCanon(canon, b);
    const cc = resolveCanon(canon, c);
    if (ca === cb || cb === cc || cc === ca) {
      removedDegenerateTriangles += 1;
      continue;
    }
    outIndices32[outIdxCount++] = mapVert(a);
    outIndices32[outIdxCount++] = mapVert(b);
    outIndices32[outIdxCount++] = mapVert(c);
  }
  const sliced32 = outIndices32.subarray(0, outIdxCount);
  const compactIndices = outVerts <= 65535 ? new Uint16Array(sliced32) : sliced32;
  return { order, outVerts, compactIndices, removedDegenerateTriangles };
};

const copyStridedFloat64 = (
  src: ArrayLike<number>,
  order: Uint32Array,
  count: number,
  stride: number,
): Float64Array => {
  const dst = new Float64Array(count * stride);
  for (let w = 0; w < count; w += 1) {
    const sBase = order[w]! * stride;
    const dBase = w * stride;
    for (let k = 0; k < stride; k += 1) dst[dBase + k] = src[sBase + k]!;
  }
  return dst;
};

const copyStridedUint32 = (
  src: ArrayLike<number>,
  order: Uint32Array,
  count: number,
  stride: number,
): Uint32Array => {
  const dst = new Uint32Array(count * stride);
  for (let w = 0; w < count; w += 1) {
    const sBase = order[w]! * stride;
    const dBase = w * stride;
    for (let k = 0; k < stride; k += 1) dst[dBase + k] = src[sBase + k]!;
  }
  return dst;
};

const buildUnchangedResult = (
  input: WeldMeshInput,
  layout: AttributeLayout,
  triBefore: number,
): WeldedMeshResult => ({
  positions: input.positions,
  normals: input.normals,
  ...(input.uvs ? { uvs: input.uvs } : {}),
  ...(input.uv1 ? { uv1: input.uv1 } : {}),
  ...(input.waterDepth ? { waterDepth: input.waterDepth } : {}),
  ...(input.waterCascade ? { waterCascade: input.waterCascade } : {}),
  ...(input.skyAccess ? { skyAccess: input.skyAccess } : {}),
  ...(input.skyExposure ? { skyExposure: input.skyExposure } : {}),
  ...(input.pomBounds ? { pomBounds: input.pomBounds } : {}),
  ...(input.lightBake ? { lightBake: input.lightBake } : {}),
  ...(input.faceEdge ? { faceEdge: input.faceEdge } : {}),
  ...(input.faceSt ? { faceSt: input.faceSt } : {}),
  ...(input.colors ? { colors: input.colors } : {}),
  ...(input.tangents ? { tangents: input.tangents } : {}),
  ...(input.joints ? { joints: input.joints } : {}),
  ...(input.weights ? { weights: input.weights } : {}),
  indices: input.indices,
  vertexCountBefore: layout.vertexCount,
  vertexCountAfter: layout.vertexCount,
  triangleCountBefore: triBefore,
  triangleCountAfter: triBefore,
  removedDegenerateTriangles: 0,
});

const copyBounds = (input: WeldMeshInput, order: Uint32Array, outVerts: number) =>
  input.pomBounds ? { pomBounds: copyStridedFloat64(input.pomBounds, order, outVerts, 4) } : {};
const copyWorldAuxStreams = (
  input: WeldMeshInput,
  order: Uint32Array,
  outVerts: number,
): Partial<WeldedMeshResult> => ({
  ...(input.waterDepth
    ? { waterDepth: copyStridedFloat64(input.waterDepth, order, outVerts, 1) }
    : {}),
  ...(input.waterCascade
    ? { waterCascade: copyStridedFloat64(input.waterCascade, order, outVerts, 3) }
    : {}),
  ...(input.skyAccess
    ? { skyAccess: copyStridedFloat64(input.skyAccess, order, outVerts, 1) }
    : {}),
  ...(input.skyExposure
    ? { skyExposure: copyStridedFloat64(input.skyExposure, order, outVerts, 1) }
    : {}),
  ...(input.lightBake
    ? { lightBake: copyStridedFloat64(input.lightBake, order, outVerts, 4) }
    : {}),
  ...(input.faceEdge ? { faceEdge: copyStridedFloat64(input.faceEdge, order, outVerts, 2) } : {}),
  ...(input.faceSt ? { faceSt: copyStridedFloat64(input.faceSt, order, outVerts, 2) } : {}),
});

/** Welds identical vertices by spatial + attribute hash and strips degenerate triangles. */
export const weldIndexedMesh = (input: WeldMeshInput): WeldedMeshResult => {
  const layout = resolveAttributeLayout(input);
  const triBefore = input.indices.length / 3;
  const canon = deduplicateVertices(input, layout);
  if (canon === null && isUnchangedUniqueMesh(input.indices, layout.vertexCount)) {
    return buildUnchangedResult(input, layout, triBefore);
  }
  const { order, outVerts, compactIndices, removedDegenerateTriangles } =
    compactTrianglesAndVertices(input.indices, layout.vertexCount, canon);
  return {
    positions: copyStridedFloat64(input.positions, order, outVerts, 3),
    normals: copyStridedFloat64(input.normals, order, outVerts, 3),
    ...(input.uvs ? { uvs: copyStridedFloat64(input.uvs, order, outVerts, 2) } : {}),
    ...(input.uv1 ? { uv1: copyStridedFloat64(input.uv1, order, outVerts, 2) } : {}),
    ...copyBounds(input, order, outVerts),
    ...copyWorldAuxStreams(input, order, outVerts),
    ...(input.colors && layout.colorStride > 0
      ? { colors: copyStridedFloat64(input.colors, order, outVerts, layout.colorStride) }
      : {}),
    ...(input.tangents ? { tangents: copyStridedFloat64(input.tangents, order, outVerts, 4) } : {}),
    ...(input.joints && layout.jointStride > 0
      ? { joints: copyStridedUint32(input.joints, order, outVerts, layout.jointStride) }
      : {}),
    ...(input.weights ? { weights: copyStridedFloat64(input.weights, order, outVerts, 4) } : {}),
    indices: compactIndices,
    vertexCountBefore: layout.vertexCount,
    vertexCountAfter: outVerts,
    triangleCountBefore: triBefore,
    triangleCountAfter: compactIndices.length / 3,
    removedDegenerateTriangles,
  };
};

/** Welds a primitive geometry record while preserving material and sourceNodeId metadata. */
export const weldPrimitiveGeometry = (primitive: WeldPrimitiveInput): WeldedPrimitiveResult => {
  const welded = weldIndexedMesh(primitive);
  return {
    ...welded,
    ...(primitive.material === undefined ? {} : { material: primitive.material }),
    ...(primitive.sourceNodeId === undefined ? {} : { sourceNodeId: primitive.sourceNodeId }),
  };
};

export interface WeldMeshInput {
  readonly positions: ArrayLike<number>;
  readonly normals: ArrayLike<number>;
  readonly uvs?: ArrayLike<number>;
  readonly colors?: ArrayLike<number>;
  readonly tangents?: ArrayLike<number>;
  readonly joints?: ArrayLike<number>;
  readonly weights?: ArrayLike<number>;
  readonly indices: ArrayLike<number>;
}

export interface WeldPrimitiveInput extends WeldMeshInput {
  readonly material?: number;
  readonly sourceNodeId?: string;
}

export interface WeldMeshOptions {
  /** Optional quantization epsilon; 0 (default) requires exact bit-level attribute equality. */
  readonly epsilon?: number;
}

export interface WeldedMeshResult {
  readonly positions: Float64Array;
  readonly normals: Float64Array;
  readonly uvs?: Float64Array;
  readonly colors?: Float64Array;
  readonly tangents?: Float64Array;
  readonly joints?: Uint32Array;
  readonly weights?: Float64Array;
  readonly indices: Uint16Array | Uint32Array;
  readonly vertexCountBefore: number;
  readonly vertexCountAfter: number;
  readonly triangleCountBefore: number;
  readonly triangleCountAfter: number;
  readonly removedDegenerateTriangles: number;
}

export interface WeldedPrimitiveResult extends WeldedMeshResult {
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

const mixWord = (h: number, word: number): number => {
  let x = (h ^ word) >>> 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x85ebca6b) >>> 0;
  x ^= x >>> 13;
  x = Math.imul(x, 0xc2b2ae35) >>> 0;
  return (x ^ (x >>> 16)) >>> 0;
};

const hashFloat = (h: number, value: number, invEps: number): number => {
  if (Number.isNaN(value)) return mixWord(h, 0x7fc00000);
  if (invEps > 0) {
    const q = Math.round(value * invEps) | 0;
    return mixWord(h, q >>> 0);
  }
  HASH_F64[0] = value === 0 ? 0 : value;
  return mixWord(mixWord(h, HASH_U32[0]!), HASH_U32[1]!);
};

const hashSlice = (
  h: number,
  values: ArrayLike<number>,
  base: number,
  stride: number,
  invEps: number,
): number => {
  let acc = h;
  for (let i = 0; i < stride; i += 1) {
    acc = hashFloat(acc, values[base + i]!, invEps);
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

const resolveAttributeLayout = (input: WeldMeshInput): AttributeLayout => {
  if (input.positions.length % 3 !== 0 || input.normals.length !== input.positions.length) {
    throw new Error('WeldMeshInput positions and normals must be matching VEC3 arrays.');
  }
  if (input.indices.length % 3 !== 0) {
    throw new Error('WeldMeshInput indices must form complete triangles.');
  }
  const vertexCount = input.positions.length / 3;
  if (input.uvs !== undefined && input.uvs.length !== vertexCount * 2) {
    throw new Error('WeldMeshInput uvs must match VEC2 vertex count.');
  }
  if (input.tangents !== undefined && input.tangents.length !== vertexCount * 4) {
    throw new Error('WeldMeshInput tangents must match VEC4 vertex count.');
  }
  if (input.weights !== undefined && input.weights.length !== vertexCount * 4) {
    throw new Error('WeldMeshInput weights must match VEC4 vertex count.');
  }
  return {
    vertexCount,
    colorStride: resolveColorStride(input.colors, vertexCount),
    jointStride: resolveJointStride(input.joints, vertexCount),
    hasUvs: input.uvs !== undefined,
    hasTangents: input.tangents !== undefined,
    hasWeights: input.weights !== undefined,
  };
};

const hashVertex = (
  input: WeldMeshInput,
  layout: AttributeLayout,
  v: number,
  invEps: number,
): number => {
  let h = 2166136261;
  h = hashSlice(h, input.positions, v * 3, 3, invEps);
  h = hashSlice(h, input.normals, v * 3, 3, invEps);
  if (input.uvs) h = hashSlice(h, input.uvs, v * 2, 2, invEps);
  if (input.colors && layout.colorStride > 0) {
    h = hashSlice(h, input.colors, v * layout.colorStride, layout.colorStride, invEps);
  }
  if (input.tangents) {
    const tBase = v * 4;
    h = hashSlice(h, input.tangents, tBase, 3, invEps);
    h = hashFloat(h, input.tangents[tBase + 3]!, 0);
  }
  if (input.joints && layout.jointStride > 0) {
    const jBase = v * layout.jointStride;
    for (let i = 0; i < layout.jointStride; i += 1) h = mixWord(h, input.joints[jBase + i]! >>> 0);
  }
  if (input.weights) h = hashSlice(h, input.weights, v * 4, 4, invEps);
  return h;
};

const floatEq = (a: number, b: number, invEps: number): boolean => {
  if (invEps > 0) return Math.round(a * invEps) === Math.round(b * invEps);
  return a === b || (Number.isNaN(a) && Number.isNaN(b));
};

const sliceEq = (
  arr: ArrayLike<number>,
  baseA: number,
  baseB: number,
  stride: number,
  invEps: number,
): boolean => {
  for (let i = 0; i < stride; i += 1) {
    if (!floatEq(arr[baseA + i]!, arr[baseB + i]!, invEps)) return false;
  }
  return true;
};

const tangentAndSkinEqual = (
  input: WeldMeshInput,
  layout: AttributeLayout,
  a: number,
  b: number,
  invEps: number,
): boolean => {
  if (input.tangents) {
    if (!sliceEq(input.tangents, a * 4, b * 4, 3, invEps)) return false;
    if (!floatEq(input.tangents[a * 4 + 3]!, input.tangents[b * 4 + 3]!, 0)) return false;
  }
  if (input.joints && layout.jointStride > 0) {
    const js = layout.jointStride;
    if (!sliceEq(input.joints, a * js, b * js, js, 0)) return false;
  }
  return !input.weights || sliceEq(input.weights, a * 4, b * 4, 4, invEps);
};

const verticesEqual = (
  input: WeldMeshInput,
  layout: AttributeLayout,
  a: number,
  b: number,
  invEps: number,
): boolean => {
  if (!sliceEq(input.positions, a * 3, b * 3, 3, invEps)) return false;
  if (!sliceEq(input.normals, a * 3, b * 3, 3, invEps)) return false;
  if (input.uvs && !sliceEq(input.uvs, a * 2, b * 2, 2, invEps)) return false;
  if (input.colors && layout.colorStride > 0) {
    const cs = layout.colorStride;
    if (!sliceEq(input.colors, a * cs, b * cs, cs, invEps)) return false;
  }
  return tangentAndSkinEqual(input, layout, a, b, invEps);
};

const nextPow2 = (minSize: number): number => {
  let cap = 16;
  while (cap < minSize) cap *= 2;
  return cap;
};

const deduplicateVertices = (
  input: WeldMeshInput,
  layout: AttributeLayout,
  invEps: number,
): Uint32Array => {
  const n = layout.vertexCount;
  const bucketCount = nextPow2(n * 2);
  const mask = bucketCount - 1;
  const buckets = new Int32Array(bucketCount).fill(-1);
  const next = new Int32Array(n).fill(-1);
  const canon = new Uint32Array(n);
  for (let v = 0; v < n; v += 1) {
    const slot = hashVertex(input, layout, v, invEps) & mask;
    let cur = buckets[slot]!;
    let match = -1;
    while (cur !== -1) {
      if (verticesEqual(input, layout, cur, v, invEps)) {
        match = cur;
        break;
      }
      cur = next[cur]!;
    }
    if (match !== -1) {
      canon[v] = match;
    } else {
      canon[v] = v;
      next[v] = buckets[slot]!;
      buckets[slot] = v;
    }
  }
  return canon;
};

const compactTrianglesAndVertices = (
  indices: ArrayLike<number>,
  vertexCount: number,
  canon: Uint32Array,
) => {
  const remap = new Int32Array(vertexCount).fill(-1);
  const order = new Uint32Array(vertexCount);
  const outIndices32 = new Uint32Array(indices.length);
  let outVerts = 0;
  let outIdxCount = 0;
  let removedDegenerateTriangles = 0;
  const mapVert = (orig: number): number => {
    if (orig < 0 || orig >= vertexCount) {
      throw new Error(`WeldMeshInput index ${orig} out of bounds [0, ${vertexCount}).`);
    }
    const c = canon[orig]!;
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
    if (a < 0 || a >= vertexCount || b < 0 || b >= vertexCount || c < 0 || c >= vertexCount) {
      throw new Error('WeldMeshInput triangle index out of vertex bounds.');
    }
    const ca = canon[a]!;
    const cb = canon[b]!;
    const cc = canon[c]!;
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

/** Welds identical vertices by spatial + attribute hash and strips degenerate triangles. */
export const weldIndexedMesh = (
  input: WeldMeshInput,
  options?: WeldMeshOptions,
): WeldedMeshResult => {
  const layout = resolveAttributeLayout(input);
  const eps = options?.epsilon ?? 0;
  const invEps = eps > 0 && Number.isFinite(eps) ? 1 / eps : 0;
  const canon = deduplicateVertices(input, layout, invEps);
  const { order, outVerts, compactIndices, removedDegenerateTriangles } =
    compactTrianglesAndVertices(input.indices, layout.vertexCount, canon);
  const triBefore = input.indices.length / 3;
  return {
    positions: copyStridedFloat64(input.positions, order, outVerts, 3),
    normals: copyStridedFloat64(input.normals, order, outVerts, 3),
    ...(input.uvs ? { uvs: copyStridedFloat64(input.uvs, order, outVerts, 2) } : {}),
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
export const weldPrimitiveGeometry = (
  primitive: WeldPrimitiveInput,
  options?: WeldMeshOptions,
): WeldedPrimitiveResult => {
  const welded = weldIndexedMesh(primitive, options);
  return {
    ...welded,
    ...(primitive.material === undefined ? {} : { material: primitive.material }),
    ...(primitive.sourceNodeId === undefined ? {} : { sourceNodeId: primitive.sourceNodeId }),
  };
};

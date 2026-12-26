import { FNV1A_OFFSET, FNV1A_PRIME, nextPow2 } from '@ashfox/internal-contracts';
import { quantizeUnitByte } from './binary';

type OptionalStreamKey =
  | 'uvs'
  | 'uv1'
  | 'waterDepth'
  | 'waterCascade'
  | 'skyAccess'
  | 'skyExposure'
  | 'pomBounds'
  | 'lightBake'
  | 'faceEdge'
  | 'faceSt'
  | 'colors'
  | 'tangents'
  | 'joints'
  | 'weights';

interface WeldPrimitiveInput {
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
  readonly material?: number;
  readonly sourceNodeId?: string;
}

interface WeldedPrimitiveResult extends WeldPrimitiveInput {
  readonly vertexCountBefore: number;
  readonly vertexCountAfter: number;
  readonly triangleCountBefore: number;
  readonly triangleCountAfter: number;
  readonly removedDegenerateTriangles: number;
}

type StreamKind = 'float' | 'unitByte' | 'bytePair' | 'uint' | 'noWeld';

interface ActiveStream {
  readonly key: OptionalStreamKey;
  readonly values: ArrayLike<number>;
  readonly stride: number;
  readonly kind: StreamKind;
}

const FIXED_STREAMS: readonly (readonly [OptionalStreamKey, number, StreamKind, string])[] = [
  ['pomBounds', 4, 'float', 'VEC4'],
  ['uvs', 2, 'float', 'VEC2'],
  ['uv1', 2, 'float', 'VEC2'],
  ['waterDepth', 1, 'float', 'SCALAR'],
  ['waterCascade', 3, 'float', 'VEC3'],
  ['skyAccess', 1, 'unitByte', 'SCALAR'],
  ['skyExposure', 1, 'unitByte', 'SCALAR'],
  ['faceEdge', 2, 'bytePair', 'VEC2'],
  ['faceSt', 2, 'bytePair', 'VEC2'],
  ['lightBake', 4, 'noWeld', 'VEC4'],
  ['tangents', 4, 'float', 'VEC4'],
  ['weights', 4, 'float', 'VEC4'],
];

const HASH_F64 = new Float64Array(1);
const HASH_U32 = new Uint32Array(HASH_F64.buffer);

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
  for (let i = 0; i < stride; i += 1) acc = hashFloat(acc, values[base + i]!);
  return acc;
};

const resolveDynamicStride = (
  values: ArrayLike<number>,
  vertexCount: number,
  a: number,
  b: number,
  message: string,
): number => {
  if (values.length === vertexCount * b) return b;
  if (values.length === vertexCount * a) return a;
  throw new Error(message);
};

const resolveActiveStreams = (
  input: WeldPrimitiveInput,
): { readonly vertexCount: number; readonly streams: readonly ActiveStream[] } => {
  if (input.positions.length % 3 !== 0 || input.normals.length !== input.positions.length) {
    throw new Error('WeldMeshInput positions and normals must be matching VEC3 arrays.');
  }
  if (input.indices.length % 3 !== 0) {
    throw new Error('WeldMeshInput indices must form complete triangles.');
  }
  const n = input.positions.length / 3;
  const streams: ActiveStream[] = [];
  for (const [key, stride, kind, label] of FIXED_STREAMS) {
    const values = input[key];
    if (values === undefined) continue;
    if (values.length !== n * stride) {
      throw new Error(`WeldMeshInput ${key} must match ${label} vertex count.`);
    }
    streams.push({ key, values, stride, kind });
  }
  if (input.colors !== undefined) {
    const stride = resolveDynamicStride(
      input.colors,
      n,
      3,
      4,
      'WeldMeshInput colors must match VEC3 or VEC4 vertex count.',
    );
    streams.push({ key: 'colors', values: input.colors, stride, kind: 'float' });
  }
  if (input.joints !== undefined) {
    const stride = resolveDynamicStride(
      input.joints,
      n,
      1,
      4,
      'WeldMeshInput joints must match scalar or VEC4 vertex count.',
    );
    streams.push({ key: 'joints', values: input.joints, stride, kind: 'uint' });
  }
  return { vertexCount: n, streams };
};

const hashStreamAt = (h: number, stream: ActiveStream, v: number): number => {
  const { values, stride, kind } = stream;
  if (kind === 'noWeld') return h;
  if (kind === 'unitByte') return mixWord(h, quantizeUnitByte(values[v]!));
  if (kind === 'bytePair') {
    return mixWord(h, (values[v * 2]! & 0xff) | ((values[v * 2 + 1]! & 0xff) << 8));
  }
  if (kind === 'uint') {
    let acc = h;
    for (let i = 0; i < stride; i += 1) acc = mixWord(acc, values[v * stride + i]! >>> 0);
    return acc;
  }
  return hashSlice(h, values, v * stride, stride);
};

const hashVertex = (
  input: WeldPrimitiveInput,
  streams: readonly ActiveStream[],
  v: number,
): number => {
  let h = hashSlice(hashSlice(FNV1A_OFFSET, input.positions, v * 3, 3), input.normals, v * 3, 3);
  for (const s of streams) h = hashStreamAt(h, s, v);
  return finalizeHash(h);
};

const sliceEq = (arr: ArrayLike<number>, baseA: number, baseB: number, stride: number): boolean => {
  for (let i = 0; i < stride; i += 1) {
    const x = arr[baseA + i]!;
    const y = arr[baseB + i]!;
    if (x !== y && !(Number.isNaN(x) && Number.isNaN(y))) return false;
  }
  return true;
};

const streamEqAt = (s: ActiveStream, a: number, b: number): boolean => {
  if (s.kind === 'noWeld') return true;
  if (s.kind === 'unitByte')
    return quantizeUnitByte(s.values[a]!) === quantizeUnitByte(s.values[b]!);
  return sliceEq(s.values, a * s.stride, b * s.stride, s.stride);
};

const verticesEqual = (
  input: WeldPrimitiveInput,
  streams: readonly ActiveStream[],
  a: number,
  b: number,
): boolean => {
  if (!sliceEq(input.positions, a * 3, b * 3, 3) || !sliceEq(input.normals, a * 3, b * 3, 3)) {
    return false;
  }
  for (const s of streams) if (!streamEqAt(s, a, b)) return false;
  return true;
};

const findDuplicateVertex = (
  input: WeldPrimitiveInput,
  streams: readonly ActiveStream[],
  buckets: Int32Array,
  next: Int32Array,
  slot: number,
  v: number,
): number => {
  for (let cur = buckets[slot]!; cur !== -1; cur = next[cur]!) {
    if (verticesEqual(input, streams, cur, v)) return cur;
  }
  return -1;
};

const deduplicateVertices = (
  input: WeldPrimitiveInput,
  vertexCount: number,
  streams: readonly ActiveStream[],
): Uint32Array | null => {
  const bucketCount = nextPow2(vertexCount * 2, 16);
  const mask = bucketCount - 1;
  const buckets = new Int32Array(bucketCount).fill(-1);
  const next = new Int32Array(vertexCount);
  let canon: Uint32Array | null = null;
  for (let v = 0; v < vertexCount; v += 1) {
    const slot = hashVertex(input, streams, v) & mask;
    const match = findDuplicateVertex(input, streams, buckets, next, slot, v);
    if (match !== -1) {
      if (canon === null) {
        canon = new Uint32Array(vertexCount);
        for (let i = 0; i < v; i += 1) canon[i] = i;
      }
      canon[v] = match;
    } else {
      if (canon !== null) canon[v] = v;
      next[v] = buckets[slot]!;
      buckets[slot] = v;
    }
  }
  return canon;
};

const assertTriangleInBounds = (a: number, b: number, c: number, vertexCount: number): void => {
  if (
    !Number.isInteger(a) ||
    a < 0 ||
    a >= vertexCount ||
    !Number.isInteger(b) ||
    b < 0 ||
    b >= vertexCount ||
    !Number.isInteger(c) ||
    c < 0 ||
    c >= vertexCount
  ) {
    throw new Error('WeldMeshInput triangle index out of vertex bounds.');
  }
};

const isUnchangedUniqueMesh = (indices: ArrayLike<number>, vertexCount: number): boolean => {
  const seen = new Uint8Array(vertexCount);
  let referencedCount = 0;
  for (let i = 0; i < indices.length; i += 3) {
    const [a, b, c] = [indices[i]!, indices[i + 1]!, indices[i + 2]!];
    assertTriangleInBounds(a, b, c, vertexCount);
    if (a === b || b === c || c === a) return false;
    for (const v of [a, b, c]) {
      if (seen[v] === 0) {
        seen[v] = 1;
        referencedCount += 1;
      }
    }
  }
  return referencedCount === vertexCount;
};

const compactTrianglesAndVertices = (
  indices: ArrayLike<number>,
  vertexCount: number,
  canon: Uint32Array | null,
  owners?: import('../contract').TriangleOwners,
) => {
  const remap = new Int32Array(vertexCount).fill(-1);
  const order = new Uint32Array(vertexCount);
  const outIndices32 = new Uint32Array(indices.length);
  let outVerts = 0;
  let outIdxCount = 0;
  let removedDegenerateTriangles = 0;
  const resolve = (idx: number) => (canon === null ? idx : canon[idx]!);
  const mapVert = (c: number): number => {
    let mapped = remap[c]!;
    if (mapped === -1) {
      mapped = outVerts;
      remap[c] = mapped;
      order[outVerts++] = c;
    }
    return mapped;
  };
  for (let i = 0; i < indices.length; i += 3) {
    const [a, b, c] = [indices[i]!, indices[i + 1]!, indices[i + 2]!];
    assertTriangleInBounds(a, b, c, vertexCount);
    const [ca, cb, cc] = [resolve(a), resolve(b), resolve(c)];
    if (ca === cb || cb === cc || cc === ca) {
      removedDegenerateTriangles += 1;
      continue;
    }
    if (owners) owners[outIdxCount / 3] = owners[i / 3];
    outIndices32[outIdxCount++] = mapVert(ca);
    outIndices32[outIdxCount++] = mapVert(cb);
    outIndices32[outIdxCount++] = mapVert(cc);
  }
  if (owners && outIdxCount) owners.length = outIdxCount / 3;
  const sliced32 = outIndices32.subarray(0, outIdxCount);
  const compactIndices = outVerts <= 65535 ? new Uint16Array(sliced32) : sliced32;
  return { order, outVerts, compactIndices, removedDegenerateTriangles };
};

const copyStrided = <T extends Float64Array | Uint32Array>(
  src: ArrayLike<number>,
  order: Uint32Array,
  count: number,
  stride: number,
  dst: T,
): T => {
  for (let w = 0; w < count; w += 1) {
    const sBase = order[w]! * stride;
    const dBase = w * stride;
    for (let k = 0; k < stride; k += 1) dst[dBase + k] = src[sBase + k]!;
  }
  return dst;
};

/** Welds identical vertices by spatial + attribute hash and strips degenerate triangles. */
export const weldPrimitiveGeometry = (
  input: WeldPrimitiveInput,
  owners?: import('../contract').TriangleOwners,
): WeldedPrimitiveResult => {
  const { vertexCount, streams } = resolveActiveStreams(input);
  const triBefore = input.indices.length / 3;
  const canon = deduplicateVertices(input, vertexCount, streams);
  if (canon === null && isUnchangedUniqueMesh(input.indices, vertexCount)) {
    return {
      ...input,
      vertexCountBefore: vertexCount,
      vertexCountAfter: vertexCount,
      triangleCountBefore: triBefore,
      triangleCountAfter: triBefore,
      removedDegenerateTriangles: 0,
    };
  }
  const { order, outVerts, compactIndices, removedDegenerateTriangles } =
    compactTrianglesAndVertices(input.indices, vertexCount, canon, owners);
  const compacted: Partial<Record<OptionalStreamKey, ArrayLike<number>>> = {};
  for (const s of streams) {
    compacted[s.key] = copyStrided(
      s.values,
      order,
      outVerts,
      s.stride,
      s.kind === 'uint'
        ? new Uint32Array(outVerts * s.stride)
        : new Float64Array(outVerts * s.stride),
    );
  }
  return {
    positions: copyStrided(input.positions, order, outVerts, 3, new Float64Array(outVerts * 3)),
    normals: copyStrided(input.normals, order, outVerts, 3, new Float64Array(outVerts * 3)),
    ...compacted,
    indices: compactIndices,
    vertexCountBefore: vertexCount,
    vertexCountAfter: outVerts,
    triangleCountBefore: triBefore,
    triangleCountAfter: compactIndices.length / 3,
    removedDegenerateTriangles,
    ...(input.material === undefined ? {} : { material: input.material }),
    ...(input.sourceNodeId === undefined ? {} : { sourceNodeId: input.sourceNodeId }),
  };
};

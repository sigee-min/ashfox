/**
 * Deterministic post-transform vertex-cache triangle ordering (Tipsify) and vertex-fetch
 * ordering for indexed triangle lists. Used for the portable encoding, where the
 * optimized encoding's library reorder in `meshopt.ts` does not run.
 */

/** Cache size the triangle ordering targets; FIFO caches of 16..32 entries are typical. */
export const VERTEX_CACHE_SIZE = 16;

/** Average cache miss ratio (misses per triangle) for a FIFO post-transform cache. */
export const fifoCacheMissRatio = (
  indices: ArrayLike<number>,
  vertexCount: number,
  cacheSize: number = VERTEX_CACHE_SIZE,
): number => {
  const triangles = Math.floor(indices.length / 3);
  if (triangles === 0) return 0;
  const insertedAt = new Float64Array(vertexCount).fill(Number.NEGATIVE_INFINITY);
  let misses = 0;
  for (let i = 0; i < indices.length; i += 1) {
    const vertex = indices[i]!;
    if (misses - insertedAt[vertex]! <= cacheSize) continue;
    insertedAt[vertex] = misses;
    misses += 1;
  }
  return misses / triangles;
};

interface Adjacency {
  readonly offsets: Uint32Array;
  readonly triangles: Uint32Array;
}

const buildAdjacency = (indices: ArrayLike<number>, vertexCount: number): Adjacency => {
  const offsets = new Uint32Array(vertexCount + 1);
  for (let i = 0; i < indices.length; i += 1) offsets[indices[i]! + 1] += 1;
  for (let v = 0; v < vertexCount; v += 1) offsets[v + 1] += offsets[v]!;
  const cursor = offsets.slice(0, vertexCount);
  const triangles = new Uint32Array(indices.length);
  for (let i = 0; i < indices.length; i += 1) {
    const vertex = indices[i]!;
    triangles[cursor[vertex]!] = Math.floor(i / 3);
    cursor[vertex] += 1;
  }
  return { offsets, triangles };
};

interface TipsifyState {
  readonly indices: ArrayLike<number>;
  readonly adjacency: Adjacency;
  readonly live: Int32Array;
  readonly cacheTime: Float64Array;
  readonly emitted: Uint8Array;
  readonly deadEnd: number[];
  readonly output: Uint32Array;
  readonly cacheSize: number;
  outputLength: number;
  time: number;
  cursor: number;
}

const createTipsifyState = (
  indices: ArrayLike<number>,
  vertexCount: number,
  cacheSize: number,
): TipsifyState => {
  const adjacency = buildAdjacency(indices, vertexCount);
  const live = new Int32Array(vertexCount);
  for (let v = 0; v < vertexCount; v += 1) {
    live[v] = adjacency.offsets[v + 1]! - adjacency.offsets[v]!;
  }
  return {
    indices,
    adjacency,
    live,
    cacheTime: new Float64Array(vertexCount),
    emitted: new Uint8Array(Math.floor(indices.length / 3)),
    deadEnd: [],
    output: new Uint32Array(indices.length),
    cacheSize,
    outputLength: 0,
    time: cacheSize + 1,
    cursor: 0,
  };
};

const emitTriangle = (state: TipsifyState, triangle: number, candidates: number[]): void => {
  state.emitted[triangle] = 1;
  for (let corner = 0; corner < 3; corner += 1) {
    const vertex = state.indices[triangle * 3 + corner]!;
    state.output[state.outputLength] = vertex;
    state.outputLength += 1;
    state.deadEnd.push(vertex);
    candidates.push(vertex);
    state.live[vertex] -= 1;
    if (state.time - state.cacheTime[vertex]! > state.cacheSize) {
      state.cacheTime[vertex] = state.time;
      state.time += 1;
    }
  }
};

const fanVertex = (state: TipsifyState, vertex: number): number[] => {
  const candidates: number[] = [];
  const { offsets, triangles } = state.adjacency;
  for (let slot = offsets[vertex]!; slot < offsets[vertex + 1]!; slot += 1) {
    const triangle = triangles[slot]!;
    if (state.emitted[triangle] === 0) emitTriangle(state, triangle, candidates);
  }
  return candidates;
};

const skipDeadEnd = (state: TipsifyState): number => {
  while (state.deadEnd.length > 0) {
    const vertex = state.deadEnd.pop()!;
    if (state.live[vertex]! > 0) return vertex;
  }
  while (state.cursor < state.live.length) {
    if (state.live[state.cursor]! > 0) return state.cursor;
    state.cursor += 1;
  }
  return -1;
};

const nextFanVertex = (state: TipsifyState, candidates: readonly number[]): number => {
  let best = -1;
  let bestPriority = -1;
  for (const vertex of candidates) {
    const live = state.live[vertex]!;
    if (live <= 0) continue;
    const age = state.time - state.cacheTime[vertex]!;
    const priority = age + 2 * live <= state.cacheSize ? age : 0;
    if (priority > bestPriority) {
      bestPriority = priority;
      best = vertex;
    }
  }
  return best >= 0 ? best : skipDeadEnd(state);
};

/** Tipsify triangle ordering (linear time, deterministic); triangle winding is preserved. */
export const tipsifyTriangles = (
  indices: ArrayLike<number>,
  vertexCount: number,
  cacheSize: number = VERTEX_CACHE_SIZE,
): Uint32Array => {
  const state = createTipsifyState(indices, vertexCount, cacheSize);
  let vertex = indices.length >= 3 ? indices[0]! : -1;
  while (vertex >= 0) {
    vertex = nextFanVertex(state, fanVertex(state, vertex));
  }
  return state.output;
};

/**
 * Old-to-new vertex remap in first-use order (unreferenced vertices keep their relative
 * order at the end), or `null` when the existing order already matches.
 */
export const vertexFetchRemap = (
  indices: ArrayLike<number>,
  vertexCount: number,
): Uint32Array | null => {
  const remap = new Uint32Array(vertexCount).fill(0xffffffff);
  let next = 0;
  for (let i = 0; i < indices.length; i += 1) {
    const vertex = indices[i]!;
    if (remap[vertex] !== 0xffffffff) continue;
    remap[vertex] = next;
    next += 1;
  }
  let identity = true;
  for (let v = 0; v < vertexCount; v += 1) {
    if (remap[v] === 0xffffffff) {
      remap[v] = next;
      next += 1;
    }
    identity &&= remap[v] === v;
  }
  return identity ? null : remap;
};

/** Reorders an interleaved-by-vertex attribute array with an old-to-new vertex remap. */
export const remapVertexAttribute = (
  values: ArrayLike<number>,
  componentCount: number,
  remap: Uint32Array,
): number[] => {
  const out = new Array<number>(values.length);
  for (let vertex = 0; vertex < remap.length; vertex += 1) {
    const source = vertex * componentCount;
    const target = remap[vertex]! * componentCount;
    for (let component = 0; component < componentCount; component += 1) {
      out[target + component] = values[source + component]!;
    }
  }
  return out;
};

const isIndexedTriangleList = (indices: ArrayLike<number>, vertexCount: number): boolean => {
  if (indices.length < 6 || indices.length % 3 !== 0) return false;
  for (let i = 0; i < indices.length; i += 1) {
    const vertex = indices[i]!;
    if (!Number.isInteger(vertex) || vertex < 0 || vertex >= vertexCount) return false;
  }
  return true;
};

export interface VertexCacheOrder {
  /** Reordered (and fetch-remapped) triangle list. */
  readonly indices: Uint32Array;
  /** Old-to-new vertex remap to apply to every attribute, or `null` for no change. */
  readonly remap: Uint32Array | null;
}

/**
 * Orders triangles for the post-transform cache (kept only when it strictly lowers the
 * FIFO miss ratio) and then vertices by first use. The triangle set, winding and vertex
 * set are preserved; output is a pure function of the input.
 */
export const optimizeVertexCache = (
  indices: ArrayLike<number>,
  vertexCount: number,
): VertexCacheOrder => {
  if (!isIndexedTriangleList(indices, vertexCount)) {
    return { indices: Uint32Array.from(indices), remap: null };
  }
  const tipsified = tipsifyTriangles(indices, vertexCount);
  const ordered =
    fifoCacheMissRatio(tipsified, vertexCount) < fifoCacheMissRatio(indices, vertexCount)
      ? tipsified
      : Uint32Array.from(indices);
  const remap = vertexFetchRemap(ordered, vertexCount);
  if (remap !== null) {
    for (let i = 0; i < ordered.length; i += 1) ordered[i] = remap[ordered[i]!]!;
  }
  return { indices: ordered, remap };
};

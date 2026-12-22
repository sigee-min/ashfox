/**
 * Deterministic post-transform vertex-cache triangle ordering (Tipsify) and vertex-fetch
 * ordering for indexed triangle lists. Used for the portable encoding, where the
 * optimized encoding's library reorder in `meshopt.ts` does not run.
 */

/** Cache size the triangle ordering targets; FIFO caches of 16..32 entries are typical. */
const VERTEX_CACHE_SIZE = 16;

const resetTimestamps = (timestamps: Uint32Array, base: number, length: number): number => {
  if (base <= 0xffffffff - length) return base;
  timestamps.fill(0);
  return VERTEX_CACHE_SIZE + 1;
};

/**
 * End timestamp for a FIFO post-transform cache scan over `indices` using epoch-stamped
 * `timestamps` (all prior entries `< start - VERTEX_CACHE_SIZE`). Stops early once misses
 * exceed `maxMisses`.
 */
const fifoMissEnd = (
  indices: ArrayLike<number>,
  timestamps: Uint32Array,
  start: number,
  maxMisses: number = Number.POSITIVE_INFINITY,
): number => {
  let misses = start;
  const stopAt = start + maxMisses;
  for (let i = 0; i < indices.length; i += 1) {
    const vertex = indices[i]!;
    if (misses - timestamps[vertex]! <= VERTEX_CACHE_SIZE) continue;
    timestamps[vertex] = misses;
    misses += 1;
    if (misses > stopAt) return misses;
  }
  return misses;
};

/** Builds CSR vertex-to-triangle adjacency, populating `offsets` and vertex degree `live`. */
const buildAdjacencyTriangles = (
  indices: ArrayLike<number>,
  vertexCount: number,
  offsets: Uint32Array,
  live: Int32Array,
): Uint32Array => {
  for (let i = 0; i < indices.length; i += 1) live[indices[i]!] += 1;
  for (let v = 0; v < vertexCount; v += 1) offsets[v + 1] = offsets[v]! + live[v]!;
  const triangleCount = indices.length / 3;
  const triangles = new Uint32Array(indices.length);
  for (let triangle = 0, i = 0; triangle < triangleCount; triangle += 1) {
    for (let corner = 0; corner < 3; corner += 1, i += 1) {
      const vertex = indices[i]!;
      triangles[offsets[vertex]!] = triangle;
      offsets[vertex] += 1;
    }
  }
  for (let v = 0; v < vertexCount; v += 1) offsets[v] -= live[v]!;
  return triangles;
};

const nextFanVertex = (
  output: Uint32Array,
  fanStart: number,
  fanEnd: number,
  live: Int32Array,
  cacheTime: Uint32Array,
  time: number,
): number => {
  let best = -1;
  let bestPriority = -1;
  for (let i = fanStart; i < fanEnd; i += 1) {
    const vertex = output[i]!;
    const remaining = live[vertex]!;
    if (remaining <= 0) continue;
    const age = time - cacheTime[vertex]!;
    const priority = age + 2 * remaining <= VERTEX_CACHE_SIZE ? age : 0;
    if (priority > bestPriority) {
      bestPriority = priority;
      best = vertex;
    }
  }
  return best;
};

/** Tipsify triangle ordering (linear time, deterministic); triangle winding is preserved. */
const tipsifyTriangles = (
  indices: ArrayLike<number>,
  vertexCount: number,
  cacheTime: Uint32Array,
  output: Uint32Array,
): number => {
  const offsets = new Uint32Array(vertexCount + 1);
  const live = new Int32Array(vertexCount);
  const triangles = buildAdjacencyTriangles(indices, vertexCount, offsets, live);
  const emitted = new Uint8Array(indices.length / 3);
  const deadEnd: number[] = [];
  let outputLength = 0;
  let time = VERTEX_CACHE_SIZE + 1;
  let cursor = 0;
  let vertex = indices.length >= 3 ? indices[0]! : -1;
  while (vertex >= 0) {
    const fanStart = outputLength;
    const end = offsets[vertex + 1]!;
    for (let slot = offsets[vertex]!; slot < end; slot += 1) {
      const triangle = triangles[slot]!;
      if (emitted[triangle] !== 0) continue;
      emitted[triangle] = 1;
      for (let corner = 0; corner < 3; corner += 1) {
        const cornerVertex = indices[triangle * 3 + corner]!;
        output[outputLength] = cornerVertex;
        outputLength += 1;
        live[cornerVertex] -= 1;
        if (live[cornerVertex]! > 0) deadEnd.push(cornerVertex);
        if (time - cacheTime[cornerVertex]! > VERTEX_CACHE_SIZE) {
          cacheTime[cornerVertex] = time;
          time += 1;
        }
      }
    }
    vertex = nextFanVertex(output, fanStart, outputLength, live, cacheTime, time);
    while (vertex < 0 && deadEnd.length > 0) {
      const candidate = deadEnd.pop()!;
      if (live[candidate]! > 0) vertex = candidate;
    }
    while (vertex < 0 && cursor < vertexCount) {
      if (live[cursor]! > 0) vertex = cursor;
      else cursor += 1;
    }
  }
  return time + VERTEX_CACHE_SIZE + 1;
};

const fillVertexFetchRemap = (
  indices: ArrayLike<number>,
  remap: Uint32Array,
): Uint32Array | null => {
  remap.fill(0xffffffff);
  let next = 0;
  for (let i = 0; i < indices.length; i += 1) {
    const vertex = indices[i]!;
    if (remap[vertex] !== 0xffffffff) continue;
    remap[vertex] = next;
    next += 1;
  }
  let identity = true;
  for (let v = 0; v < remap.length; v += 1) {
    if (remap[v] === 0xffffffff) {
      remap[v] = next;
      next += 1;
    }
    identity &&= remap[v] === v;
  }
  return identity ? null : remap;
};

/**
 * Old-to-new vertex remap in first-use order (unreferenced vertices keep their relative
 * order at the end), or `null` when the existing order already matches.
 */
export const vertexFetchRemap = (
  indices: ArrayLike<number>,
  vertexCount: number,
): Uint32Array | null => fillVertexFetchRemap(indices, new Uint32Array(vertexCount));

/** Reorders an interleaved-by-vertex attribute array with an old-to-new vertex remap. */
export const remapVertexAttribute = (
  values: ArrayLike<number>,
  componentCount: number,
  remap: Uint32Array,
): Float64Array => {
  const out = new Float64Array(values.length);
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

interface VertexCacheOrder {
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
  const timestamps = new Uint32Array(vertexCount);
  const output = new Uint32Array(indices.length);
  const nextTime = tipsifyTriangles(indices, vertexCount, timestamps, output);
  const tipsifiedStart = resetTimestamps(timestamps, nextTime, indices.length);
  const tipsifiedEnd = fifoMissEnd(output, timestamps, tipsifiedStart);
  const tipsifiedMisses = tipsifiedEnd - tipsifiedStart;
  const originalStart = resetTimestamps(
    timestamps,
    tipsifiedEnd + VERTEX_CACHE_SIZE + 1,
    indices.length,
  );
  const originalMisses =
    fifoMissEnd(indices, timestamps, originalStart, tipsifiedMisses) - originalStart;
  if (tipsifiedMisses >= originalMisses) output.set(indices);
  const remap = fillVertexFetchRemap(output, timestamps);
  if (remap !== null) {
    for (let i = 0; i < output.length; i += 1) output[i] = remap[output[i]!]!;
  }
  return { indices: output, remap };
};

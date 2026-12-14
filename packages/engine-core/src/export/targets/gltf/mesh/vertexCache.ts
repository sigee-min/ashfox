import { tipsifyTriangles, fifoCacheMissRatio } from './triangleOrder';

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

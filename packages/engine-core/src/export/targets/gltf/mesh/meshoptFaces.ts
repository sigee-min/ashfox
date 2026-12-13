import { WORLD_FACE_EDGE } from '../../../../../../../packages/library/sdk/spec/worldManifest';

// Edge kinds and extents are constant across each face. Bucket whole triangles before the
// cache reorder so meshopt's vertex deltas encode long runs of identical face data. The
// high two bytes of each stream exclude the per-corner lighting.
export const groupFaceTriangles = (
  indices: Uint32Array,
  sky: DataView,
  light: DataView,
): Uint32Array => {
  const keyAt = (i: number): number => {
    const offset = indices[i]! * WORLD_FACE_EDGE.viewByteStride + 2;
    return sky.getUint16(offset, true) | (light.getUint16(offset, true) << 16);
  };
  // Keep the first-seen order and reuse each triangle's bucket during scatter.
  const offsets = new Map<number, { cursor: number }>();
  const buckets = new Array<{ cursor: number }>(indices.length / 3);
  for (let i = 0; i < indices.length; i += 3) {
    const key = keyAt(i);
    let bucket = offsets.get(key);
    if (!bucket) {
      bucket = { cursor: 0 };
      offsets.set(key, bucket);
    }
    bucket.cursor += 3;
    buckets[i / 3] = bucket;
  }
  if (offsets.size < 2) return indices;
  let start = 0;
  for (const bucket of offsets.values()) {
    const size = bucket.cursor;
    bucket.cursor = start;
    start += size;
  }
  const grouped = new Uint32Array(indices.length);
  for (let i = 0; i < indices.length; i += 3) {
    const bucket = buckets[i / 3]!;
    const dst = bucket.cursor;
    grouped[dst] = indices[i]!;
    grouped[dst + 1] = indices[i + 1]!;
    grouped[dst + 2] = indices[i + 2]!;
    bucket.cursor += 3;
  }
  return grouped;
};

/**
 * Chunk-border gate metrics (terrain design G4): same-LOD seam T-vertices and the border-segment
 * hole length for every LOD pairing of two neighbouring chunks, measured on decoded meshes.
 */
import { mm, triangleRect, vec, weldKey, type BlockMesh, type FaceRect } from './blockglb';

const EPS = 1e-4;
const GAP_EPS = 0.004;

/** One internal chunk border: plane `axis = plane`, spanning `[lo, hi)` along the other axis. */
export interface ChunkBorder {
  readonly axis: 0 | 2;
  readonly plane: number;
  readonly lo: number;
  readonly hi: number;
}

/** Rects of one chunk LOD that touch a border plane: walls in the plane, tops ending on it. */
export interface BorderFaces {
  readonly walls: readonly FaceRect[];
  readonly tops: readonly FaceRect[];
}

export const borderFaces = (mesh: BlockMesh, border: ChunkBorder): BorderFaces => {
  const walls: FaceRect[] = [];
  const tops: FaceRect[] = [];
  for (let t = 0; t < mesh.indices.length / 3; t += 1) {
    const r = triangleRect(mesh, t);
    if (!r) continue;
    const a = border.axis;
    const touches =
      Math.abs(r.min[a] - border.plane) < EPS || Math.abs(r.max[a] - border.plane) < EPS;
    if (r.axis === a && touches) walls.push(r);
    else if (r.up && touches) tops.push(r);
  }
  return { walls, tops };
};

const along = (border: ChunkBorder): 0 | 2 => (border.axis === 0 ? 2 : 0);

const topAt = (faces: BorderFaces, border: ChunkBorder, s: number): number => {
  const c = along(border);
  let h = -Infinity;
  for (const r of faces.tops)
    if (s >= r.min[c] - EPS && s <= r.max[c] + EPS) h = Math.max(h, r.max[1]);
  return h;
};

const wallSpans = (faces: BorderFaces, border: ChunkBorder, s: number): [number, number][] => {
  const c = along(border);
  return faces.walls
    .filter((r) => s > r.min[c] + EPS && s < r.max[c] - EPS)
    .map((r) => [r.min[1], r.max[1]] as [number, number]);
};

/** Length of `[lo, hi]` not covered by the union of `spans`. */
const uncovered = (lo: number, hi: number, spans: [number, number][]): number => {
  let gap = 0;
  let y = lo;
  for (const [a, b] of [...spans].sort((p, q) => p[0] - q[0])) {
    if (a > y) gap += Math.min(a, hi) - y;
    y = Math.max(y, b);
    if (y >= hi) break;
  }
  return gap + Math.max(0, hi - y);
};

export interface SeamHoles {
  /** Metres of border (1 m samples) with any see-through gap between the two chunks. */
  readonly holeM: number;
  /** Largest vertical gap found on one sample, in metres. */
  readonly maxGapM: number;
}

/**
 * Border-segment method: at each 1 m sample the band between the two chunks' tops must be covered
 * by the union of both chunks' walls lying in the border plane.
 */
export const seamHoles = (a: BorderFaces, b: BorderFaces, border: ChunkBorder): SeamHoles => {
  let [holeM, maxGapM] = [0, 0];
  for (let s = border.lo + 0.5; s < border.hi; s += 1) {
    const [ha, hb] = [topAt(a, border, s), topAt(b, border, s)];
    if (!Number.isFinite(ha) || !Number.isFinite(hb)) continue;
    const gap = uncovered(Math.min(ha, hb), Math.max(ha, hb), [
      ...wallSpans(a, border, s),
      ...wallSpans(b, border, s),
    ]);
    if (gap > GAP_EPS) {
      holeM += 1;
      maxGapM = Math.max(maxGapM, gap);
    }
  }
  return { holeM, maxGapM };
};

const planeVertices = (mesh: BlockMesh, border: ChunkBorder): number[][] => {
  const out: number[][] = [];
  for (let v = 0; v < mesh.positions.length / 3; v += 1) {
    const p = vec(mesh.positions, v, 3);
    if (Math.abs(p[border.axis]! - border.plane) < EPS) out.push(p);
  }
  return out;
};

const planeEdges = (mesh: BlockMesh, border: ChunkBorder): [number[], number[], number][] => {
  const out: [number[], number[], number][] = [];
  for (let t = 0; t < mesh.indices.length / 3; t += 1) {
    for (let k = 0; k < 3; k += 1) {
      const p = vec(mesh.positions, mesh.indices[t * 3 + k]!, 3);
      const q = vec(mesh.positions, mesh.indices[t * 3 + ((k + 1) % 3)]!, 3);
      if (Math.abs(p[border.axis]! - border.plane) > EPS) continue;
      if (Math.abs(q[border.axis]! - border.plane) > EPS) continue;
      const diff = [0, 1, 2].filter((c) => Math.abs(p[c]! - q[c]!) > EPS);
      if (diff.length === 1) out.push([p, q, diff[0]!]);
    }
  }
  return out;
};

const lineKey = (axis: number, p: readonly number[]): string =>
  `${axis}|${[0, 1, 2].map((c) => (c === axis ? '*' : mm(p[c]!))).join(',')}`;

const crossTVertices = (
  from: BlockMesh,
  into: BlockMesh,
  border: ChunkBorder,
  out: Set<string>,
) => {
  const lines = new Map<string, number[][]>();
  for (const p of planeVertices(from, border)) {
    for (const axis of [1, along(border)]) {
      const k = lineKey(axis, p);
      const list = lines.get(k);
      if (list) list.push(p);
      else lines.set(k, [p]);
    }
  }
  for (const [p, q, axis] of planeEdges(into, border)) {
    const [lo, hi] = [Math.min(p[axis]!, q[axis]!), Math.max(p[axis]!, q[axis]!)];
    for (const v of lines.get(lineKey(axis, p)) ?? []) {
      if (v[axis]! > lo + EPS && v[axis]! < hi - EPS) out.add(weldKey(v[0]!, v[1]!, v[2]!));
    }
  }
};

/** Same-LOD seam: vertices of either chunk strictly inside a border-plane edge of the other. */
export const seamTVertices = (a: BlockMesh, b: BlockMesh, border: ChunkBorder): number => {
  const out = new Set<string>();
  crossTVertices(a, b, border, out);
  crossTVertices(b, a, border, out);
  return out.size;
};

const uniqueRects = (rects: readonly FaceRect[]): FaceRect[] => {
  const seen = new Map<string, FaceRect>();
  for (const r of rects) seen.set(`${weldKey(...r.min)}|${weldKey(...r.max)}`, r);
  return [...seen.values()];
};

/**
 * Area (m²) where the two chunks' border walls lie back to back in the border plane: the same
 * face owned twice (design 2-7 single-owner rule). Both triangles of a quad share one rect.
 */
export const seamWallOverlap = (a: BorderFaces, b: BorderFaces, border: ChunkBorder): number => {
  const c = along(border);
  let area = 0;
  for (const ra of uniqueRects(a.walls)) {
    for (const rb of uniqueRects(b.walls)) {
      const s = Math.min(ra.max[c], rb.max[c]) - Math.max(ra.min[c], rb.min[c]);
      const y = Math.min(ra.max[1], rb.max[1]) - Math.max(ra.min[1], rb.min[1]);
      if (s > EPS && y > EPS) area += s * y;
    }
  }
  return area;
};

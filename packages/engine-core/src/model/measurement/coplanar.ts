import { cross3, dot3, length3, scale3, sub3 } from '../../math/vec3';
import type { Vec2, Vec3 } from '../identity';
import {
  CUBE_FACE_DIRECTIONS,
  CUBE_FACE_FRAMES,
  type CubeFaceDirection,
  type CubeNode,
  type SceneGraph,
} from '../scene';
import { buildParentChain, cubeLocalCorners, restPoint, restVector } from './geometry';

interface Face {
  readonly direction: CubeFaceDirection;
  readonly points: readonly Vec3[];
  readonly normal: Vec3;
  readonly area: number;
}

interface Bounds {
  readonly min: Vec3;
  readonly max: Vec3;
}

interface Box extends Bounds {
  readonly id: string;
  readonly faces: readonly Face[];
}

interface SurfaceIssue {
  readonly targets: readonly string[];
  readonly message: string;
}

const roundoff = 128 * Number.EPSILON;
const axes = [0, 1, 2] as const;

const makeFace = (
  corners: readonly Vec3[],
  edges: readonly Vec3[],
  direction: CubeFaceDirection,
): Face => {
  const {
    corners: indices,
    axes: [n, i, j],
    normalSign,
  } = CUBE_FACE_FRAMES[direction];
  const points = [0, 3, 6, 9].map(
    (i) => corners[4 * indices[i]! + 2 * indices[i + 1]! + indices[i + 2]!]!,
  );
  const cross = cross3(edges[i]!, edges[j]!);
  const area = length3(cross);
  // A reflection reverses winding. Orient toward the face along its transformed axis.
  const sign = dot3(cross, edges[n]!) * normalSign > 0 ? 1 : -1;
  const normal = scale3(cross, sign / area);
  return { direction, points, normal, area };
};

const emptyBounds = () => ({
  min: [Infinity, Infinity, Infinity] as [number, number, number],
  max: [-Infinity, -Infinity, -Infinity] as [number, number, number],
});

const extend = (bounds: ReturnType<typeof emptyBounds>, min: Vec3, max: Vec3): void => {
  for (const i of axes) {
    bounds.min[i] = Math.min(bounds.min[i], min[i]);
    bounds.max[i] = Math.max(bounds.max[i], max[i]);
  }
};

const restBox = (scene: SceneGraph, cube: CubeNode): Box | null | undefined => {
  const result = buildParentChain(scene.nodes, cube, cube.id);
  if (!result.ok) return undefined;
  if (result.chain.some((n) => !n.visible)) return null;
  if (result.chain.some((n) => n.transform.scale.includes(0))) return undefined;
  const local = cubeLocalCorners(cube);
  const edges = [4, 2, 1].map((i) => restVector(sub3(local[i]!, local[0]!), result.chain));
  const corners = local.map((p) => restPoint(p, result.chain));
  if (!corners.every((p) => p.every(Number.isFinite))) return undefined;
  const faces = CUBE_FACE_DIRECTIONS.filter((d) => cube.faces[d].enabled).map((d) =>
    makeFace(corners, edges, d),
  );
  if (faces.some((f) => !Number.isFinite(f.area) || !f.normal.every(Number.isFinite)))
    return undefined;
  const bounds = emptyBounds();
  for (const point of corners) extend(bounds, point, point);
  return { id: cube.id, faces, ...bounds };
};

const clip = (polygon: readonly Vec2[], axis: 0 | 1, limit: 0 | 1): Vec2[] => {
  const output: Vec2[] = [];
  let prev = polygon[polygon.length - 1]!;
  for (const next of polygon) {
    const a = prev[axis] - limit;
    const b = next[axis] - limit;
    if (a * b < 0) {
      const t = a / (a - b);
      const other = 1 - axis;
      const value = prev[other]! + t * (next[other]! - prev[other]!);
      output.push(axis === 0 ? [limit, value] : [value, limit]);
    }
    if (limit === 0 ? b >= 0 : b <= 0) output.push(next);
    prev = next;
  }
  return output;
};

const polygonArea = (polygon: readonly Vec2[]): number => {
  let twice = 0;
  const start = polygon[0]!;
  for (let i = 2; i < polygon.length; i++) {
    const a = polygon[i - 1]!,
      b = polygon[i]!;
    twice += (a[0] - start[0]) * (b[1] - start[1]) - (b[0] - start[0]) * (a[1] - start[1]);
  }
  return Math.abs(twice) / 2;
};

// Map the smaller parallelogram to a unit square using its reciprocal basis.
// This also handles shear from nested non-uniform scales.
const clippedArea = (a: Face, b: Face): number => {
  const p = a.points[0]!;
  // Clip in the same translated coordinates as the polygon so shared edges coincide.
  const u = sub3(a.points[1]!, p),
    v = sub3(a.points[3]!, p);
  const n = cross3(u, v);
  const x = cross3(v, n),
    y = cross3(n, u);
  const det = dot3(n, n);
  let polygon = b.points.map((q): Vec2 => {
    const delta = sub3(q, p);
    return [dot3(delta, x) / det, dot3(delta, y) / det];
  });
  for (const axis of [0, 1] as const) polygon = clip(clip(polygon, axis, 0), axis, 1);
  const fraction = polygonArea(polygon);
  return fraction > roundoff ? fraction * a.area : 0;
};

const parallel = (f: Face, g: Face) =>
  dot3(f.normal, g.normal) > 0 && length3(cross3(f.normal, g.normal)) <= roundoff;

interface Work {
  pairs: number;
  gaps: number;
}

const faceGap = (f: Face, g: Face, work?: Work) => {
  if (work) work.gaps++;
  return Math.max(...g.points.map((p) => Math.abs(dot3(f.normal, sub3(p, f.points[0]!)))));
};

const checkPair = (a: Box, b: Box, tolerance: number, work?: Work): SurfaceIssue | undefined => {
  for (const f of a.faces)
    for (const g of b.faces) {
      if (!parallel(f, g)) continue;
      const gap = faceGap(f, g, work);
      if (gap > tolerance) continue;
      const area = f.area <= g.area ? clippedArea(f, g) : clippedArea(g, f);
      if (area > 0)
        return {
          targets: [a.id, b.id],
          message: `Coplanar overlap between ${a.id}.${f.direction} and ${b.id}.${g.direction} (gap ${gap.toFixed(3)}u, area ${Number(area.toPrecision(8))}u²). Partition the shared surface or trim one solid.`,
        };
    }
  return undefined;
};

type Leaf = Bounds & { readonly leaf: Box };
type Tree = Leaf | (Bounds & { readonly left: Tree; readonly right: Tree });

type Axis = (typeof axes)[number];
const compareCenter = (a: Box, b: Box, axis: Axis): number =>
  a.min[axis] + a.max[axis] - (b.min[axis] + b.max[axis]);

const splitRange = (
  indices: Uint32Array,
  low: number,
  high: number,
  compare: (a: number, b: number) => number,
): number => {
  const pivot = indices[(low + high) >>> 1]!;
  let i = low,
    j = high;
  for (;;) {
    while (compare(indices[i]!, pivot) < 0) i++;
    while (compare(indices[j]!, pivot) > 0) j--;
    if (i >= j) return j;
    const tmp = indices[i]!;
    indices[i++] = indices[j]!;
    indices[j--] = tmp;
  }
};

// Partition [start, end) around the median. Equal centres inherit the preceding
// split axes in most-recent-first order, then the stable root order.
const partition = (
  indices: Uint32Array,
  start: number,
  end: number,
  mid: number,
  boxes: readonly Box[],
  order: readonly Axis[],
): void => {
  const compare = (a: number, b: number): number => {
    for (const axis of order) {
      const delta = compareCenter(boxes[a]!, boxes[b]!, axis);
      if (delta) return delta;
    }
    return a - b;
  };
  let low = start,
    high = end - 1;
  while (low < high) {
    const split = splitRange(indices, low, high, compare) + 1;
    if (mid === split) break;
    if (mid < split) high = split - 1;
    else low = split;
  }
};

const treeOf = (boxes: Box[], leaves: Leaf[]): Tree => {
  const indices = Uint32Array.from(boxes, (_, i) => i);
  const build = (start: number, end: number, prior: readonly Axis[]): Tree => {
    if (end - start === 1) {
      const leaf = boxes[indices[start]!]!;
      const node = { min: leaf.min, max: leaf.max, leaf };
      leaves.push(node);
      return node;
    }
    const bounds = emptyBounds();
    for (let i = start; i < end; i++) {
      const box = boxes[indices[i]!]!;
      extend(bounds, box.min, box.max);
    }
    const size = sub3(bounds.max, bounds.min);
    const axis = axes.reduce((i, j) => (size[i] >= size[j] ? i : j));
    const mid = (start + end) >>> 1;
    const order = [axis, ...prior.filter((a) => a !== axis)];
    // The outer diagnostic loop visits the private box list in root-axis order.
    if (!prior.length) boxes.sort((a, b) => compareCenter(a, b, axis));
    else partition(indices, start, end, mid, boxes, order);
    return { ...bounds, left: build(start, mid, order), right: build(mid, end, order) };
  };
  return build(0, boxes.length, []);
};

const query = (a: Box, tree: Tree, tolerance: number, work?: Work): SurfaceIssue | undefined => {
  if (axes.some((i) => a.max[i] + tolerance < tree.min[i] || tree.max[i] + tolerance < a.min[i]))
    return;
  if ('leaf' in tree) {
    if (a.id >= tree.leaf.id) return;
    if (work) work.pairs++;
    return checkPair(a, tree.leaf, tolerance, work);
  }
  return query(a, tree.left, tolerance, work) ?? query(a, tree.right, tolerance, work);
};

interface Plane {
  readonly offset: number;
  readonly face: Face;
  readonly rank: number;
}

const lowerBound = (planes: readonly Plane[], offset: number): number => {
  let lo = 0,
    hi = planes.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (planes[mid]!.offset < offset) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

const planeOffset = (face: Face) => dot3(face.normal, face.points[0]!);

// Dense plane bands (e.g. tiled walls) are cheaper to search spatially.
const sparseStart = (planes: readonly Plane[], offset: number, padding: number) => {
  const start = lowerBound(planes, offset - padding);
  const limit = planes[start + 32];
  return limit && limit.offset <= offset + padding ? undefined : start;
};

// For parallel unit normals the offset difference is bounded by the gap plus
// |n1 - n2| * |point|. Allow extra roundoff for both dot products, even when
// the exact gap tolerance is capped. Overflow leaves the spatial query intact.
const planeCandidates = (leaves: readonly Leaf[], padding: number) => {
  const planes: Plane[] = leaves.flatMap(({ leaf: box }, rank) =>
    box.faces.map((face) => ({ offset: planeOffset(face), face, rank })),
  );
  if (planes.some((p) => !Number.isFinite(p.offset))) return undefined;
  planes.sort((a, b) => a.offset - b.offset);
  return (box: Box) => {
    const ranks = new Set<number>();
    for (const face of box.faces) {
      const offset = planeOffset(face);
      const start = sparseStart(planes, offset, padding);
      if (start === undefined) return undefined;
      for (let i = start; i < planes.length && planes[i]!.offset <= offset + padding; i++) {
        const p = planes[i]!;
        if (box.id < leaves[p.rank]!.leaf.id && parallel(face, p.face)) ranks.add(p.rank);
      }
    }
    // Leaf order is exactly the original left-first diagnostic order.
    return [...ranks].sort((a, b) => a - b);
  };
};

const queryCandidates = (
  box: Box,
  ranks: readonly number[],
  leaves: readonly Leaf[],
  tolerance: number,
  work?: Work,
) => {
  for (const rank of ranks) {
    const issue = query(box, leaves[rank]!, tolerance, work);
    if (issue) return issue;
  }
  return undefined;
};

/** Expression alternatives are planes. Each damage variant owns its own compiled scene. */
export const firstSurfaceIssue = (scene: SceneGraph, work?: Work): SurfaceIssue | undefined => {
  const boxes: Box[] = [];
  for (const node of Object.values(scene.nodes)) {
    if (node.kind !== 'cube') continue;
    const box = restBox(scene, node);
    if (box === undefined)
      return {
        targets: [node.id],
        message: `Invalid rest transform for ${node.id}. Restore finite, non-degenerate bounds and a valid parent chain.`,
      };
    if (box) boxes.push(box);
  }
  if (boxes.length < 2) return;
  const leaves: Leaf[] = [];
  const tree = treeOf(boxes, leaves);
  const error = roundoff * Math.max(1, ...tree.max, ...tree.min.map(Math.abs));
  const tolerance = Math.min(1e-8, error);
  const candidates = boxes.length > 2 ? planeCandidates(leaves, tolerance + 8 * error) : undefined;
  for (const box of boxes) {
    const ranks = candidates?.(box);
    const issue = ranks
      ? queryCandidates(box, ranks, leaves, tolerance, work)
      : query(box, tree, tolerance, work);
    if (issue) return issue;
  }
  return;
};

import { cross3, dot3, length3, scale3, sub3 } from '../../math/vec3';
import type { Vec2, Vec3 } from '../identity';
import {
  CUBE_FACE_DIRECTIONS,
  CUBE_FACE_FRAMES,
  type CubeFaceDirection,
  type CubeNode,
  type SceneGraph,
} from '../scene';
import { buildParentChain, cubeLocalCorners, restPoint } from './geometry';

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

const makeFace = (corners: readonly Vec3[], direction: CubeFaceDirection): Face => {
  const indices = CUBE_FACE_FRAMES[direction].corners;
  const points = [0, 3, 6, 9].map(
    (i) => corners[4 * indices[i]! + 2 * indices[i + 1]! + indices[i + 2]!]!,
  );
  const p = points[0]!;
  const cross = cross3(sub3(points[1]!, p), sub3(points[3]!, p));
  const area = length3(cross);
  // Reflections reverse winding. Orient away from the opposite corner.
  const opposite = corners[7 - corners.indexOf(p)]!;
  const normal = scale3(cross, (dot3(cross, sub3(p, opposite)) > 0 ? 1 : -1) / area);
  return { direction, points, normal, area };
};

const boundsOf = (points: readonly Vec3[]): Bounds => {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const p of points)
    for (const i of axes) {
      min[i] = Math.min(min[i], p[i]);
      max[i] = Math.max(max[i], p[i]);
    }
  return { min, max };
};

const restBox = (scene: SceneGraph, cube: CubeNode): Box | null | undefined => {
  const result = buildParentChain(scene.nodes, cube, cube.id);
  if (!result.ok) return undefined;
  if (result.chain.some((n) => !n.visible)) return null;
  if (result.chain.some((n) => n.transform.scale.includes(0))) return undefined;
  const corners = cubeLocalCorners(cube).map((p) => restPoint(p, result.chain));
  if (!corners.every((p) => p.every(Number.isFinite))) return undefined;
  const faces = CUBE_FACE_DIRECTIONS.filter((d) => cube.faces[d].enabled).map((d) =>
    makeFace(corners, d),
  );
  if (faces.some((f) => !Number.isFinite(f.area) || !f.normal.every(Number.isFinite)))
    return undefined;
  return { id: cube.id, faces, ...boundsOf(corners) };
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

const checkPair = (a: Box, b: Box, tolerance: number): SurfaceIssue | undefined => {
  for (const f of a.faces)
    for (const g of b.faces) {
      if (!parallel(f, g)) continue;
      const gap = Math.max(...g.points.map((p) => Math.abs(dot3(f.normal, sub3(p, f.points[0]!)))));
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

type Tree = Bounds & ({ readonly leaf: Box } | { readonly left: Tree; readonly right: Tree });

const treeOf = (boxes: Box[]): Tree => {
  if (boxes.length === 1) return { ...boxes[0]!, leaf: boxes[0]! };
  const bounds = boundsOf(boxes.flatMap((b) => [b.min, b.max]));
  const size = sub3(bounds.max, bounds.min);
  const axis = axes.reduce((i, j) => (size[i] >= size[j] ? i : j));
  boxes.sort((a, b) => a.min[axis] + a.max[axis] - (b.min[axis] + b.max[axis]));
  const mid = boxes.length >> 1;
  return { ...bounds, left: treeOf(boxes.slice(0, mid)), right: treeOf(boxes.slice(mid)) };
};

const query = (a: Box, tree: Tree, tolerance: number): SurfaceIssue | undefined => {
  if (axes.some((i) => a.max[i] + tolerance < tree.min[i] || tree.max[i] + tolerance < a.min[i]))
    return;
  if ('leaf' in tree) return a.id < tree.leaf.id ? checkPair(a, tree.leaf, tolerance) : undefined;
  return query(a, tree.left, tolerance) ?? query(a, tree.right, tolerance);
};

/** Expression alternatives are planes. Each damage variant owns its own compiled scene. */
export const firstSurfaceIssue = (scene: SceneGraph): SurfaceIssue | undefined => {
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
  const tree = treeOf(boxes);
  const tolerance = Math.min(1e-8, roundoff * Math.max(1, ...tree.max, ...tree.min.map(Math.abs)));
  for (const box of boxes) {
    const issue = query(box, tree, tolerance);
    if (issue) return issue;
  }
  return;
};

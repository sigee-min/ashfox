import { projectSegment, terrainAxis } from './terrainAxis';

type Point = { readonly x: number; readonly z: number };
type Path = readonly Point[];

function turn(a: Point, b: Point, c: Point) {
  return (b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x);
}

function crosses(a: Point, b: Point, c: Point, d: Point) {
  const overlaps = (p: number, q: number, u: number, v: number) =>
    Math.max(Math.min(p, q), Math.min(u, v)) <= Math.min(Math.max(p, q), Math.max(u, v));
  return (
    overlaps(a.x, b.x, c.x, d.x) &&
    overlaps(a.z, b.z, c.z, d.z) &&
    turn(a, b, c) * turn(a, b, d) <= 0 &&
    turn(c, d, a) * turn(c, d, b) <= 0
  );
}

type Bounds = {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
} & (
  | { readonly left: Bounds; readonly right: Bounds }
  | { readonly start: number; readonly end: number }
);

// Keep contiguous sections together so leaves need only their original range.
export function segmentBounds(points: Path, start = 0, end = points.length - 1): Bounds {
  if (!points.length) return { start: 0, end: 0, minX: 0, maxX: 0, minZ: 0, maxZ: 0 };
  if (end - start <= 4) {
    const part = points.slice(start, end + 1);
    const xs = part.map((p) => p.x),
      zs = part.map((p) => p.z);
    return {
      start,
      end,
      minX: Math.min(...xs),
      maxX: Math.max(...xs),
      minZ: Math.min(...zs),
      maxZ: Math.max(...zs),
    };
  }
  const mid = (start + end) >> 1;
  const left = segmentBounds(points, start, mid),
    right = segmentBounds(points, mid, end);
  return {
    left,
    right,
    minX: Math.min(left.minX, right.minX),
    maxX: Math.max(left.maxX, right.maxX),
    minZ: Math.min(left.minZ, right.minZ),
    maxZ: Math.max(left.maxZ, right.maxZ),
  };
}

export function closedRing(vertices: Path) {
  const points = [...vertices, vertices[0]!];
  return { points, bounds: segmentBounds(points) };
}

function intersects(points: Path, node: Bounds, i: number): boolean {
  const a = points[i]!,
    b = points[i + 1]!;
  if (
    Math.max(a.x, b.x) < node.minX ||
    Math.min(a.x, b.x) > node.maxX ||
    Math.max(a.z, b.z) < node.minZ ||
    Math.min(a.z, b.z) > node.maxZ
  )
    return false;
  if ('left' in node) return intersects(points, node.left, i) || intersects(points, node.right, i);
  for (let j = Math.max(i + 2, node.start); j < node.end; j++) {
    if (i === 0 && j === points.length - 2) continue;
    if (crosses(a, b, points[j]!, points[j + 1]!)) return true;
  }
  return false;
}

function validate(ring: Path) {
  const indexed = closedRing(ring);
  const n = ring.length;
  let area = 0;
  for (let i = 0; i < n; i++) {
    const a = ring[i]!,
      b = ring[(i + 1) % n]!,
      c = ring[(i + 2) % n]!;
    if (a.x === b.x && a.z === b.z) return 'has a zero length edge';
    if (turn(a, b, c) === 0 && (b.x - a.x) * (c.x - b.x) + (b.z - a.z) * (c.z - b.z) < 0)
      return 'has a folded edge';
    area += a.x * b.z - a.z * b.x;
    if (intersects(indexed.points, indexed.bounds, i)) return 'has crossing or touching edges';
  }
  return area > 0 ? indexed : 'needs a clockwise ring on a north-up map';
}

// Eight intervals per periodic Catmull–Rom span give at most 2,048 segments.
const MAX_CONTROLS = 256;
export function terrainRing(xs: readonly number[], zs: readonly number[], spline: boolean) {
  if (
    xs.length < 3 ||
    xs.length > MAX_CONTROLS ||
    xs.length !== zs.length ||
    !xs.every(Number.isFinite) ||
    !zs.every(Number.isFinite)
  )
    return `needs 3 to ${MAX_CONTROLS} paired finite boundary controls`;
  const controls = validate(xs.map((x, i) => ({ x, z: zs[i]! })));
  if (typeof controls === 'string' || !spline) return controls;
  return validate(terrainAxis(xs, zs, () => ({}), true));
}

function squaredGap(node: Bounds, x: number, z: number) {
  const dx = Math.max(node.minX - x, 0, x - node.maxX),
    dz = Math.max(node.minZ - z, 0, z - node.maxZ);
  return dx * dx + dz * dz;
}

export function nearestSection(
  path: ReturnType<typeof closedRing> | { readonly axis: Path; readonly bounds: Bounds },
  x: number,
  z: number,
) {
  const closed = 'points' in path;
  const points = closed ? path.points : path.axis;
  let best = Infinity,
    inside = false,
    index = 0,
    t = 0;
  function visit(node: Bounds, gap: number) {
    // A distant box can still change parity anywhere along the half-open ray.
    const cross = closed && node.minZ <= z && z < node.maxZ && x < node.maxX;
    if (!cross && Math.sqrt(gap) > best) return;
    if ('left' in node) {
      const l = squaredGap(node.left, x, z),
        r = squaredGap(node.right, x, z);
      if (l <= r) {
        visit(node.left, l);
        visit(node.right, r);
      } else {
        visit(node.right, r);
        visit(node.left, l);
      }
      return;
    }
    for (let i = node.start; i < node.end; i++) {
      const a = points[i]!,
        b = points[i + 1]!;
      if (cross && a.z > z !== b.z > z && x - a.x < ((b.x - a.x) * (z - a.z)) / (b.z - a.z))
        inside = !inside;
      const hit = projectSegment(a, b, x, z);
      if (hit.distance > best || (hit.distance === best && i >= index)) continue;
      best = hit.distance;
      t = hit.t;
      index = i;
    }
  }
  visit(path.bounds, 0);
  return { index, t, distance: (closed && !inside ? -1 : 1) * best };
}

type Interval = readonly [number, number];

/** The x interval of row `z` within `r` of the segment `ab`; that area is convex. */
export function capsuleRow(a: Point, b: Point, r: number, z: number): Interval | undefined {
  let min = Infinity,
    max = -Infinity;
  const take = (x: number) => {
    min = Math.min(min, x);
    max = Math.max(max, x);
  };
  for (const p of [a, b]) {
    const squared = r * r - (z - p.z) ** 2;
    if (squared < 0) continue;
    take(p.x - Math.sqrt(squared));
    take(p.x + Math.sqrt(squared));
  }
  const dx = b.x - a.x,
    dz = b.z - a.z;
  if (dz)
    for (const side of [-r / Math.hypot(dx, dz), r / Math.hypot(dx, dz)]) {
      const t = (z - a.z - side * dx) / dz;
      if (t >= 0 && t <= 1) take(a.x - side * dz + t * dx);
    }
  return min <= max ? [min, max] : undefined;
}

/** The x intervals of row `z` inside a ring, by the crossing rule of `nearestSection`. */
export function ringRow({ points, bounds }: ReturnType<typeof closedRing>, z: number) {
  const crossings: number[] = [];
  function visit(node: Bounds) {
    if (z < node.minZ || z >= node.maxZ) return;
    if ('left' in node) {
      visit(node.left);
      visit(node.right);
      return;
    }
    for (let i = node.start; i < node.end; i++) {
      const a = points[i]!,
        b = points[i + 1]!;
      if (a.z > z !== b.z > z) crossings.push(a.x + ((b.x - a.x) * (z - a.z)) / (b.z - a.z));
    }
  }
  visit(bounds);
  crossings.sort((a, b) => a - b);
  const inside: Interval[] = [];
  for (let i = 1; i < crossings.length; i += 2) inside.push([crossings[i - 1]!, crossings[i]!]);
  return inside;
}

import { projectSegment, terrainAxis } from './terrainAxis';

type Point = { readonly x: number; readonly z: number };
type Ring = readonly Point[];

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

function validate(ring: Ring) {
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
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      if (crosses(a, b, ring[j]!, ring[(j + 1) % n]!)) return 'has crossing or touching edges';
    }
  }
  if (!(area > 0)) return 'needs a clockwise ring on a north-up map';
}

// Supply periodic neighbours to the same cubic used for open terrain axes.
export function terrainRing(xs: readonly number[], zs: readonly number[], spline: boolean) {
  if (
    xs.length < 3 ||
    xs.length > 64 ||
    xs.length !== zs.length ||
    !xs.every(Number.isFinite) ||
    !zs.every(Number.isFinite)
  )
    return 'needs 3 to 64 paired finite boundary controls';
  const points = xs.map((x, i) => ({ x, z: zs[i]! }));
  const error = validate(points);
  if (error || !spline) return error ?? points;
  const ring = terrainAxis(xs, zs, () => ({}), true);
  return validate(ring) ?? ring;
}

// Compact consecutive ranges survive structured cloning and keep authored tie order.
export function segmentBounds(points: Ring) {
  const bins = [];
  for (let start = 0; start < points.length - 1; start += 8) {
    const part = points.slice(start, start + 9);
    const xs = part.map((p) => p.x),
      zs = part.map((p) => p.z);
    bins.push({
      start,
      end: start + part.length - 1,
      minX: Math.min(...xs),
      maxX: Math.max(...xs),
      minZ: Math.min(...zs),
      maxZ: Math.max(...zs),
    });
  }
  return bins;
}

type Bins = ReturnType<typeof segmentBounds>;

// A closed path counts crossings on a half-open ray. An open path uses
// the same projections and retains the earlier section at a tie.
export function nearestSection(points: Ring, bins: Bins, x: number, z: number, closed = false) {
  let best = Infinity,
    inside = false,
    index = 0,
    t = 0;
  for (const bin of bins) {
    const cross = closed && bin.minZ <= z && z < bin.maxZ && x < bin.maxX;
    const dx = Math.max(bin.minX - x, 0, x - bin.maxX),
      dz = Math.max(bin.minZ - z, 0, z - bin.maxZ);
    if (!cross && dx * dx + dz * dz >= best * best) continue;
    for (let i = bin.start; i < bin.end; i++) {
      const a = points[i]!,
        b = points[i + 1]!;
      const u = x - a.x,
        v = z - a.z,
        s = b.x - a.x,
        r = b.z - a.z;
      if (cross && a.z > z !== b.z > z && u < (s * v) / r) inside = !inside;
      const hit = projectSegment(a, b, x, z);
      if (hit.distance >= best) continue;
      best = hit.distance;
      t = hit.t;
      index = i;
    }
  }
  return { index, t, distance: (closed && !inside ? -1 : 1) * best };
}

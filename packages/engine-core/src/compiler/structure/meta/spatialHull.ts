import type { Vec3 } from '../../../model/identity';
import {
  add3,
  addScaled3,
  cross3,
  dot3,
  length3,
  normalize3,
  scale3,
  sub3,
} from '../../../math/vec3';

// The moving centre starts at zero. Keep the original solid witness through
// Minkowski expansion so a swept box reports a point on the actual solid.
interface Vertex {
  readonly p: Vec3;
  readonly witness: Vec3;
}
interface Contact {
  readonly distance: number;
  readonly normal: Vec3;
  readonly point: Vec3;
}
interface Cast {
  readonly direction: Vec3;
  readonly travel: number;
  readonly radius: number;
}

const roundoff = 1e-12;

const blend = (a: Vertex, b: Vertex, t: number): Vertex => ({
  p: addScaled3(a.p, sub3(b.p, a.p), t),
  witness: addScaled3(a.witness, sub3(b.witness, a.witness), t),
});

// Solve for first entry into a sphere or infinite cylinder in the
// perpendicular subspace. Closest approach avoids subtracting squared ranges.
function roundedEntry(offset: Vec3, velocity: Vec3, cast: Cast) {
  if (length3(offset) <= cast.radius) return 0;
  const speed2 = dot3(velocity, velocity);
  if (!speed2) return;
  const closest = dot3(offset, velocity) / speed2;
  if (closest < 0) return;
  const separation = length3(addScaled3(offset, velocity, -closest));
  if (separation > cast.radius) return;
  const t = closest - Math.sqrt(((cast.radius - separation) * (cast.radius + separation)) / speed2);
  return Math.max(0, t);
}

function roundedContact(a: Vertex, b: Vertex, cast: Cast) {
  const edge = sub3(b.p, a.p);
  const squared = dot3(edge, edge);
  const project = (v: Vec3) => (squared ? dot3(v, edge) / squared : 0);
  const reject = (v: Vec3) => addScaled3(v, edge, -project(v));
  const distance = roundedEntry(reject(a.p), reject(cast.direction), cast);
  if (distance === undefined || distance > cast.travel) return;
  const center = scale3(cast.direction, distance);
  const u = project(sub3(center, a.p));
  if (u < 0 || u > 1) return;
  const vertex = blend(a, b, u);
  return {
    depth: length3(vertex.p),
    distance,
    normal: normalize3(sub3(center, vertex.p), 0),
    point: vertex.witness,
  };
}

function supportNormal(vertices: readonly Vertex[], a: Vec3, cross: Vec3) {
  if (!length3(cross)) return;
  const n = normalize3(cross, 0);
  let positive = false,
    negative = false;
  for (const v of vertices) {
    const side = dot3(n, sub3(v.p, a));
    if (side > roundoff) positive = true;
    if (side < -roundoff) negative = true;
    if (positive && negative) return;
  }
  if (positive !== negative) return positive ? scale3(n, -1) : n;
}

function facePoint(a: Vertex, b: Vertex, c: Vertex, cross: Vec3, p: Vec3) {
  const delta = sub3(p, a.p);
  const squared = dot3(cross, cross);
  const u = dot3(cross3(delta, sub3(c.p, a.p)), cross) / squared;
  const v = dot3(cross3(sub3(b.p, a.p), delta), cross) / squared;
  if (u < -roundoff || v < -roundoff || u + v > 1 + roundoff) return;
  return addScaled3(blend(a, b, u).witness, sub3(c.witness, a.witness), v);
}

function faceContact(a: Vertex, b: Vertex, c: Vertex, vertices: readonly Vertex[], cast: Cast) {
  const cross = cross3(sub3(b.p, a.p), sub3(c.p, a.p));
  const normal = supportNormal(vertices, a.p, cross);
  if (!normal) return;
  const depth = dot3(normal, a.p);
  const speed = -dot3(normal, cast.direction);
  const gap = -depth - cast.radius;
  if (gap > 0 && speed <= 0) return { depth, separated: true };
  const distance = gap > 0 ? gap / speed : 0;
  if (distance > cast.travel) return { depth, separated: true };
  const center = scale3(cast.direction, distance);
  const projected = addScaled3(center, normal, depth - dot3(normal, center));
  const point = facePoint(a, b, c, cross, projected);
  return { depth, contact: point ? { normal, distance, point } : undefined };
}

const compareNormal = (a: Vec3, b: Vec3) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

// A closed convex hull dilated by a ball consists of shifted faces,
// edge cylinders and vertex spheres. Interior chords cannot precede entry.
// Exhaustive support triples are intentional here, independent of SDK BVHs.
export function castHull(points: readonly Vec3[], offsets: readonly Vec3[], cast: Cast) {
  const vertices = points.flatMap((witness) =>
    offsets.map((offset) => ({ p: add3(witness, offset), witness })),
  );
  let best: Contact | undefined;
  let nearest = Infinity;
  const supports = Array.from(faces(vertices, cast));
  // No barycentric tolerance can bridge a strictly separating plane.
  if (supports.some((face) => face.separated)) return;
  const inside = supports.every((face) => face.depth >= 0);
  function consider(hit: Contact | undefined, depth: number) {
    if (!hit) return;
    const rank = hit.distance === 0 ? depth : 0;
    if (
      best &&
      (hit.distance - best.distance || rank - nearest || compareNormal(hit.normal, best.normal)) >=
        0
    )
      return;
    best = hit;
    nearest = rank;
  }
  for (const face of supports) {
    if (!inside && face.depth >= 0) continue;
    consider(face.contact, Math.abs(face.depth));
  }
  if (!inside && cast.radius > 0) {
    for (const [i, a] of vertices.entries()) {
      for (let j = i; j < vertices.length; j++) {
        const hit = roundedContact(a, vertices[j]!, cast);
        if (hit) consider(hit, hit.depth);
      }
    }
  }
  return best;
}

function* faces(vertices: readonly Vertex[], cast: Cast) {
  for (const [i, a] of vertices.entries()) {
    for (let j = i + 1; j < vertices.length; j++) {
      for (let k = j + 1; k < vertices.length; k++) {
        const face = faceContact(a, vertices[j]!, vertices[k]!, vertices, cast);
        if (face) yield face;
      }
    }
  }
}

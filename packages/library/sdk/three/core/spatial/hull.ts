import * as THREE from 'three';
import type { SpatialPoint, SpatialSweep } from '../../../spec/spatial';
import { SweepContact } from './contact';

const vectors = (n: number) => Array.from({ length: n }, () => new THREE.Vector3());
const capacity = 128;
const slack = 1e-12;

// Incrementally triangulate the Minkowski sum. A convex triangulation has
// at most 2V-4 faces. Scratch is reused even when the supporting facet changes.
export class SpatialHull extends SweepContact {
  private readonly vertices = vectors(capacity);
  private readonly seen = new Uint8Array(capacity);
  private readonly witnesses = vectors(capacity);
  private readonly faces = new Uint16Array(6 * capacity);
  private readonly horizon = new Uint16Array(12 * capacity);
  private used = 0;
  private edges = 0;
  private readonly interior = new THREE.Vector3();
  private readonly ab = new THREE.Vector3();
  private readonly ac = new THREE.Vector3();
  private readonly temp = new THREE.Vector3();
  private readonly projected = new THREE.Vector3();
  private readonly cross = new THREE.Vector3();
  private readonly along = new THREE.Vector3();

  private plane(a: number, b: number, c: number) {
    const p = this.vertices[a]!;
    this.ab.subVectors(this.vertices[b]!, p);
    this.ac.subVectors(this.vertices[c]!, p);
    return this.cross.crossVectors(this.ab, this.ac).normalize();
  }

  private face(a: number, b: number, c: number) {
    const inward =
      this.plane(a, b, c).dot(this.temp.subVectors(this.interior, this.vertices[a]!)) > 0;
    this.faces[this.used++] = a;
    this.faces[this.used++] = inward ? c : b;
    this.faces[this.used++] = inward ? b : c;
  }

  private edge(a: number, b: number) {
    for (let i = 0; i < this.edges; i += 2) {
      if (this.horizon[i] !== b || this.horizon[i + 1] !== a) continue;
      this.edges -= 2;
      this.horizon[i] = this.horizon[this.edges]!;
      this.horizon[i + 1] = this.horizon[this.edges + 1]!;
      return;
    }
    this.horizon[this.edges++] = a;
    this.horizon[this.edges++] = b;
  }

  private extend(v: number) {
    this.edges = 0;
    for (let i = this.used - 3; i >= 0; i -= 3) {
      const a = this.faces[i]!,
        b = this.faces[i + 1]!,
        c = this.faces[i + 2]!;
      if (
        this.plane(a, b, c).dot(this.temp.subVectors(this.vertices[v]!, this.vertices[a]!)) <= slack
      )
        continue;
      this.edge(a, b);
      this.edge(b, c);
      this.edge(c, a);
      this.used -= 3;
      this.faces.copyWithin(i, this.used, this.used + 3);
    }
    for (let i = 0; i < this.edges; i += 2) this.face(this.horizon[i]!, this.horizon[i + 1]!, v);
  }

  private build(count: number) {
    const first = this.vertices[0]!;
    let b = 0,
      c = 0,
      d = 0,
      best = 0;
    for (let i = 1; i < count; i++) {
      const distance = first.distanceToSquared(this.vertices[i]!);
      if (distance > best) {
        best = distance;
        b = i;
      }
    }
    this.ab.subVectors(this.vertices[b]!, first);
    best = 0;
    for (let i = 1; i < count; i++) {
      const area = this.cross
        .crossVectors(this.ab, this.temp.subVectors(this.vertices[i]!, first))
        .lengthSq();
      if (area > best) {
        best = area;
        c = i;
      }
    }
    this.plane(0, b, c);
    best = 0;
    for (let i = 1; i < count; i++) {
      const height = Math.abs(this.cross.dot(this.temp.subVectors(this.vertices[i]!, first)));
      if (height > best) {
        best = height;
        d = i;
      }
    }
    if (best <= slack) return false;
    this.interior
      .copy(first)
      .add(this.vertices[b]!)
      .add(this.vertices[c]!)
      .add(this.vertices[d]!)
      .multiplyScalar(0.25);
    this.used = 0;
    this.face(0, b, c);
    this.face(0, b, d);
    this.face(0, c, d);
    this.face(b, c, d);
    for (let i = 1; i < count; i++) if (i !== b && i !== c && i !== d) this.extend(i);
    return this.used > 0 && this.used <= this.faces.length;
  }

  private rounded(a: number, b: number, s: SpatialSweep) {
    const p = this.vertices[a]!;
    const edge = this.along.subVectors(this.vertices[b]!, p);
    const square = edge.lengthSq() || 1;
    this.delta.copy(p).addScaledVector(edge, -p.dot(edge) / square);
    this.speed.copy(this.direction).addScaledVector(edge, -this.direction.dot(edge) / square);
    if (this.delta.length() <= s.radius) this.time = 0;
    else this.entry(s);
    const t = this.time;
    if (t < 0 || t > s.travel) return;
    this.center.copy(this.direction).multiplyScalar(t);
    const u = this.temp.subVectors(this.center, p).dot(edge) / square;
    if (u < 0 || u > 1) return;
    this.projected.copy(p).addScaledVector(edge, u);
    this.n.subVectors(this.center, this.projected).normalize();
    this.depth = this.projected.length();
    if (!this.better()) return;
    const left = this.witnesses[a]!,
      right = this.witnesses[b]!;
    this.point.x = left.x + (right.x - left.x) * u;
    this.point.y = left.y + (right.y - left.y) * u;
    this.point.z = left.z + (right.z - left.z) * u;
  }

  private triangle(a: number, b: number, c: number, s: SpatialSweep, inside: boolean) {
    const p = this.vertices[a]!;
    this.n.copy(this.plane(a, b, c));
    const depth = this.n.dot(p);
    if (!inside && depth >= 0) return;
    const gap = -depth - s.radius,
      speed = -this.n.dot(this.direction);
    if (gap > 0 && speed <= 0) return;
    const t = gap > 0 ? gap / speed : 0;
    if (t > s.travel) return;
    this.center.copy(this.direction).multiplyScalar(t);
    this.delta
      .copy(this.center)
      .addScaledVector(this.n, depth - this.n.dot(this.center))
      .sub(p);
    this.cross.crossVectors(this.ab, this.ac);
    const area = this.cross.lengthSq();
    const u = this.temp.crossVectors(this.delta, this.ac).dot(this.cross) / area;
    const v = this.temp.crossVectors(this.ab, this.delta).dot(this.cross) / area;
    this.time = t;
    this.depth = Math.abs(depth);
    if (!area || u < -slack || v < -slack || u + v > 1 + slack || !this.better()) return;
    const l = this.witnesses[a]!,
      m = this.witnesses[b]!,
      r = this.witnesses[c]!,
      w = 1 - u - v;
    this.point.x = l.x * w + m.x * u + r.x * v;
    this.point.y = l.y * w + m.y * u + r.y * v;
    this.point.z = l.z * w + m.z * u + r.z * v;
  }

  private solve(s: SpatialSweep) {
    this.seen.fill(0);
    let inside = true;
    for (let i = 0; i < this.used; i += 3) {
      const a = this.faces[i]!,
        normal = this.plane(a, this.faces[i + 1]!, this.faces[i + 2]!);
      const depth = normal.dot(this.vertices[a]!);
      if (depth < 0) inside = false;
      if (depth + s.radius < Math.min(0, s.travel * normal.dot(this.direction))) return;
    }
    for (let i = 0; i < this.used; i += 3) {
      const a = this.faces[i]!,
        b = this.faces[i + 1]!,
        c = this.faces[i + 2]!;
      this.triangle(a, b, c, s, inside);
      if (inside || !s.radius) continue;
      // Outward winding visits each shared edge once in either direction.
      if (a < b) this.rounded(a, b, s);
      if (b < c) this.rounded(b, c, s);
      if (c < a) this.rounded(c, a, s);
      for (let j = i; j < i + 3; j++) {
        const v = this.faces[j]!;
        if (!this.seen[v]) this.rounded(v, v, s);
        this.seen[v] = 1;
      }
    }
  }

  cast(
    min: SpatialPoint,
    max: SpatialPoint,
    points: readonly SpatialPoint[],
    aligned: boolean,
    origin: SpatialPoint,
    s: SpatialSweep,
  ) {
    this.distance = this.rank = Infinity;
    this.direction.fromArray(s.direction);
    if (aligned && s.axial) {
      this.box(min, max, origin, s);
      return true;
    }
    const size = aligned ? 8 : points.length;
    if (size * s.count > capacity) return false;
    let count = 0;
    for (let i = 0; i < size; i++) {
      const p = points[i]!;
      const x = (aligned ? (i & 1 ? max : min)[0] : p[0]) - origin[0];
      const y = (aligned ? (i & 2 ? max : min)[1] : p[1]) - origin[1];
      const z = (aligned ? (i & 4 ? max : min)[2] : p[2]) - origin[2];
      for (let j = 0; j < s.count; j++) {
        const o = s.offsets[j]!;
        const w = this.witnesses[count]!.set(x, y, z);
        this.vertices[count++]!.set(w.x + o[0], w.y + o[1], w.z + o[2]);
      }
    }
    if (!this.build(count)) return false;
    this.solve(s);
    this.point.add(this.temp.fromArray(origin));
    return true;
  }
}

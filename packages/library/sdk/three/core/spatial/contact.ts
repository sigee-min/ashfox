import * as THREE from 'three';
import type { SpatialPoint, SpatialSweep } from '../../../spec/spatial';

const epsilon = 1e-12;

export class SweepContact {
  readonly point = new THREE.Vector3();
  readonly normal = new THREE.Vector3();
  distance = Infinity;
  protected readonly direction = new THREE.Vector3();
  protected readonly low = new THREE.Vector3();
  protected readonly high = new THREE.Vector3();
  protected readonly delta = new THREE.Vector3();
  protected readonly speed = new THREE.Vector3();
  protected readonly center = new THREE.Vector3();
  protected readonly n = new THREE.Vector3();
  protected rank = Infinity;
  private readonly breaks = new Float64Array(8);

  protected depth = Infinity;
  protected better() {
    const t = this.time,
      depth = this.depth;
    const rank = t === 0 ? depth : 0;
    if (
      (t - this.distance ||
        rank - this.rank ||
        this.n.x - this.normal.x ||
        this.n.y - this.normal.y ||
        this.n.z - this.normal.z) >= 0
    )
      return false;
    this.distance = t;
    this.rank = rank;
    this.normal.copy(this.n);
    return true;
  }

  // Closest approach to an affine subspace, after removing tangential motion.
  protected time = Infinity;
  protected entry(s: SpatialSweep) {
    const radius = s.radius;
    this.time = Infinity;
    const speed2 = this.speed.lengthSq();
    if (!speed2) return;
    const closest = this.delta.dot(this.speed) / speed2;
    const d = this.delta.addScaledVector(this.speed, -closest).length();
    this.time = d > radius ? Infinity : closest - Math.sqrt(((radius - d) * (radius + d)) / speed2);
  }

  private cut(t: number, count: number, travel: number) {
    if (!(t > 0 && t < travel)) return count;
    let i = count;
    while (i > 0 && this.breaks[i - 1]! > t) {
      this.breaks[i] = this.breaks[i - 1]!;
      i--;
    }
    this.breaks[i] = t;
    return count + 1;
  }

  private nearestFace() {
    for (let i = 0; i < 3; i++)
      for (let sign = -1; sign <= 1; sign += 2) {
        const face = (sign < 0 ? this.low : this.high).getComponent(i);
        const depth = Math.abs(face - this.center.getComponent(i));
        this.n.set(0, 0, 0).setComponent(i, sign);
        this.depth = depth;
        this.time = 0;
        if (this.better()) this.point.copy(this.center).setComponent(i, face);
      }
  }

  // Between consecutive slab crossings the set of clamped coordinates is fixed.
  // Squared distance to the box is therefore one quadratic, even at a rounded corner.
  private segment(at: number, s: SpatialSweep) {
    const lo = this.breaks[at]!,
      hi = this.breaks[at + 1]!;
    this.delta.set(0, 0, 0);
    this.speed.set(0, 0, 0);
    for (let i = 0; i < 3; i++) {
      const v = this.direction.getComponent(i),
        mid = v * (lo + (hi - lo) * 0.5);
      const bound = Math.max(this.low.getComponent(i), Math.min(this.high.getComponent(i), mid));
      if (bound === mid) continue;
      this.delta.setComponent(i, bound);
      this.speed.setComponent(i, v);
    }
    this.entry(s);
    const t = this.time;
    if (t < lo - epsilon || t > hi + epsilon || !Number.isFinite(t)) return false;
    this.distance = Math.max(lo, Math.min(t, hi));
    this.center.copy(this.direction).multiplyScalar(this.distance);
    this.point.copy(this.center).clamp(this.low, this.high);
    this.normal.subVectors(this.center, this.point).normalize();
    return true;
  }

  protected box(min: SpatialPoint, max: SpatialPoint, origin: SpatialPoint, s: SpatialSweep) {
    let count = 1;
    for (let i = 0; i < 3; i++) {
      const extent = Math.abs(s.offsets[0]![i]!);
      const a = min[i]! - origin[i]! - extent,
        b = max[i]! - origin[i]! + extent,
        v = s.direction[i]!;
      this.low.setComponent(i, a);
      this.high.setComponent(i, b);
      if (v && s.radius) {
        count = this.cut(a / v, count, s.travel);
        count = this.cut(b / v, count, s.travel);
      }
    }
    this.breaks[count] = s.travel;
    this.center.set(0, 0, 0);
    this.point.copy(this.center).clamp(this.low, this.high);
    const gap = this.point.length();
    if (!gap) this.nearestFace();
    else if (gap <= s.radius) {
      this.distance = 0;
      this.normal.copy(this.point).negate().normalize();
    } else if (s.radius && s.travel > 0) {
      for (let i = 0; i < count; i++) if (this.segment(i, s)) break;
    } else this.slab(s);
    if (this.distance === Infinity) return;
    for (let i = 0; i < 3; i++)
      this.point.setComponent(
        i,
        Math.max(min[i]!, Math.min(max[i]!, origin[i]! + this.point.getComponent(i))),
      );
  }

  private slab(s: SpatialSweep) {
    this.distance = -Infinity;
    let far = s.travel;
    for (let i = 0; i < 3; i++) {
      const v = this.direction.getComponent(i),
        a = this.low.getComponent(i),
        b = this.high.getComponent(i);
      if (!v) {
        if (a > 0 || b < 0) {
          this.distance = Infinity;
          return;
        }
        continue;
      }
      const t = (v > 0 ? a : b) / v;
      far = Math.min(far, (v > 0 ? b : a) / v);
      if (t < this.distance) continue;
      this.n.set(0, 0, 0).setComponent(i, v > 0 ? -1 : 1);
      if (t > this.distance || this.lexEarlier()) this.normal.copy(this.n);
      this.distance = t;
    }
    // A gap left by rounding can put the entry behind the probe.
    if (this.distance < 0 || this.distance > far) this.distance = Infinity;
    else this.point.copy(this.direction).multiplyScalar(this.distance);
  }

  private lexEarlier() {
    return (this.n.x - this.normal.x || this.n.y - this.normal.y || this.n.z - this.normal.z) < 0;
  }
}

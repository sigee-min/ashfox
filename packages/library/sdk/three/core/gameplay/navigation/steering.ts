import type { AshfoxCrowdHandle } from '../../types';
import type { NavigationRoute } from '../../../../spec/gameplay/navigation';
import type { CapsuleConfig, CapsuleState } from '../../../../spec/gameplay/control';
import type { SpatialPoint } from '../../../../spec/spatial';

function walkBucket(x: number, z: number) {
  return (Math.imul(x, 73856093) ^ Math.imul(z, 19349663)) & 2047;
}

/** One table per crowd. Slot identity is the public transform index. Stop before
 * recycling a slot. Sample actual motor motion every tick, even for stationary
 * obstacles. Missing samples produce zero velocity. Output is borrowed. */
export class NavigationCrowd {
  private readonly heads = new Int32Array(2048);
  private readonly next: Int32Array;
  private readonly cursor: Uint32Array;
  private readonly speed: Float64Array;
  private readonly positions: (CapsuleState | undefined)[];
  private readonly targets: (SpatialPoint | undefined)[];
  private readonly paths: (NavigationRoute | undefined)[];
  private readonly outputs: [number, number, number][];
  private readonly size: number;
  constructor(
    crowd: Pick<AshfoxCrowdHandle, 'capacity'>,
    private readonly config: CapsuleConfig,
  ) {
    const n = crowd.capacity;
    if (!Number.isInteger(n) || n < 1 || n > 512 || !(config.radius > 0))
      throw new RangeError('Invalid navigation crowd');
    this.size = config.radius * 6;
    this.next = new Int32Array(n);
    this.cursor = new Uint32Array(n);
    this.speed = new Float64Array(n);
    this.positions = new Array(n);
    this.paths = new Array(n);
    this.targets = new Array(n);
    this.outputs = Array.from({ length: n }, () => [-0, -0, -0]);
  }
  follow(i: number, path: NavigationRoute, speed: number) {
    if (!this.outputs[i] || !Number.isFinite(speed) || speed < 0)
      throw new RangeError('Invalid navigation agent');
    this.paths[i] = path;
    this.speed[i] = speed;
    this.cursor[i] = 0;
  }
  stop(i: number) {
    this.paths[i] = undefined;
    const v = this.outputs[i]!;
    v[0] = v[2] = 0;
  }
  sample(i: number, motion: CapsuleState) {
    if (!this.outputs[i]) throw new RangeError('Invalid navigation slot');
    this.positions[i] = motion;
  }
  velocity(i: number): SpatialPoint {
    return this.outputs[i]!;
  }
  private limit(i: number, j: number, dx: number, dz: number, dt: number) {
    const a = this.positions[i]!,
      b = this.positions[j]!;
    const x = b.position[0] - a.position[0],
      z = b.position[2] - a.position[2];
    const along = x * dx + z * dz,
      side = x * dz - z * dx;
    const diameter = this.config.radius * 2;
    if (Math.abs(b.position[1] - a.position[1]) >= this.config.height) return Infinity;
    // Reserve the merge before either follower enters it. The closer agent
    // continues first, with the transform slot as the deterministic tie break.
    const q = this.targets[i]!,
      r = this.targets[j];
    if (r && q[0] === r[0] && q[2] === r[2]) {
      const da = Math.hypot(q[0] - a.position[0], q[2] - a.position[2]),
        db = Math.hypot(q[0] - b.position[0], q[2] - b.position[2]);
      if (da > db + 1e-6 || (Math.abs(da - db) <= 1e-6 && i > j))
        return Math.max(0, (da - diameter) / dt);
    }
    if (along <= 1e-6 || Math.abs(side) >= diameter - 1e-6) return Infinity;
    return Math.max(0, (along - Math.sqrt(diameter * diameter - side * side)) / dt);
  }
  private target(i: number, s: CapsuleState) {
    const path = this.paths[i];
    if (!path || path.status === 'stale' || s.status !== 'ok') return;
    const p = s.position;
    // A mid-edge replan can round back to the previous centre. Do not
    // turn around into the following agent on the same validated link.
    if (!this.cursor[i] && path.points.length > 1) {
      const a = path.points[0]!,
        b = path.points[1]!;
      const x = p[0] - a[0],
        z = p[2] - a[2],
        dx = b[0] - a[0],
        dz = b[2] - a[2];
      const along = x * dx + z * dz;
      if (along > 0 && along <= dx * dx + dz * dz && Math.abs(x * dz - z * dx) < 1e-8)
        this.cursor[i] = 1;
    }
    for (let k = this.cursor[i]!; k < path.points.length; k++) {
      const q = path.points[k]!;
      if (Math.abs(q[1] - p[1]) > this.config.stepHeight + 1e-5) return;
      if (Math.abs(q[0] - p[0]) + Math.abs(q[2] - p[2]) > 1e-5) return q;
      this.cursor[i] = k + 1;
    }
  }
  private drive(i: number, s: CapsuleState, dt: number) {
    const q = this.targets[i];
    if (!q) return;
    const p = s.position,
      x = q[0] - p[0],
      z = q[2] - p[2],
      d = Math.sqrt(x * x + z * z);
    const dx = x / d,
      dz = z / d;
    const actual = Math.max(0, s.actual[0] * dx + s.actual[2] * dz);
    let speed = Math.min(
      this.speed[i]!,
      d / dt,
      this.config.radius / dt,
      s.contactId ? Infinity : actual / dt + dt * 40,
    );
    const u = Math.floor(p[0] / this.size),
      v = Math.floor(p[2] / this.size);
    for (let a = u - 1; a <= u + 1; a++)
      for (let b = v - 1; b <= v + 1; b++) {
        let j = this.heads[walkBucket(a, b)]!;
        for (let count = 0; j >= 0 && count < 16; count++, j = this.next[j]!)
          if (j !== i) speed = Math.min(speed, this.limit(i, j, dx, dz, dt));
      }
    const out = this.outputs[i]!;
    out[0] = dx * speed;
    out[2] = dz * speed;
  }
  steer(dt: number) {
    if (!(dt > 0 && Number.isFinite(dt))) throw new RangeError('Invalid navigation interval');
    this.heads.fill(-1);
    for (let i = this.positions.length - 1; i >= 0; i--) {
      const s = this.positions[i],
        out = this.outputs[i]!;
      out[0] = out[2] = 0;
      if (!s) continue;
      this.targets[i] = this.target(i, s);
      const h = walkBucket(
        Math.floor(s.position[0] / this.size),
        Math.floor(s.position[2] / this.size),
      );
      this.next[i] = this.heads[h]!;
      this.heads[h] = i;
    }
    for (let i = 0; i < this.positions.length; i++) {
      const s = this.positions[i];
      if (s) this.drive(i, s, dt);
    }
    this.positions.fill(undefined);
  }
}

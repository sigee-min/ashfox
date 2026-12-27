import type { NavigationChange } from '../../../adapters/v185';
import type { NavigationWindow } from '../../spec/gameplay/navigation';
import type { CapsuleConfig } from '../../spec/gameplay/control';
import type { SpatialPoint } from '../../../adapters/v185';
import type { SpatialWorld } from '../../../adapters/v185';
import { CapsuleControl, CapsuleMotion } from '../control';

export interface WalkSpan {
  key: number;
  point: SpatialPoint;
  live: boolean;
  links: Map<number, { to: WalkSpan; ok: boolean }>;
}

export class WalkTerrain {
  private readonly control: CapsuleControl;
  readonly columns = new Map<number, WalkSpan[]>();
  constructor(
    readonly grid: NavigationWindow,
    private readonly config: CapsuleConfig,
  ) {
    const { width, depth, pitch, top, min } = grid;
    if (!(
      Number.isSafeInteger(width) &&
      Number.isSafeInteger(depth) &&
      width > 0 &&
      depth > 0 &&
      width * depth <= 0x7ffffff &&
      pitch > 0 &&
      top > min[1] &&
      Number.isFinite(pitch + top + min[0] + min[1] + min[2])
    ))
      throw new RangeError('Invalid navigation window');
    this.control = new CapsuleControl(config);
  }
  cell(x: number, z: number) {
    const { width, depth } = this.grid;
    return x >= 0 && x < width && z >= 0 && z < depth ? z * width + x : -1;
  }
  locate(p: SpatialPoint) {
    const { min, pitch } = this.grid;
    return this.cell(
      Math.floor((p[0] - min[0]) / pitch + 0.5),
      Math.floor((p[2] - min[2]) / pitch + 0.5),
    );
  }
  nearest(cell: number, y: number) {
    let result: WalkSpan | undefined;
    let gap = this.config.stepHeight + 1e-6;
    for (const s of this.columns.get(cell) ?? []) {
      const d = Math.abs(s.point[1] - y);
      if (d <= gap) {
        gap = d;
        result = s;
      }
    }
    return result;
  }
  private probe(
    world: Pick<SpatialWorld, 'epoch' | 'query'>,
    p: SpatialPoint,
    dx: number,
    dz: number,
  ) {
    const s = new CapsuleMotion(p);
    this.control.step(
      world,
      world.epoch,
      s,
      {},
      { kind: 'host', velocity: [dx * 50, 0, dz * 50] },
      0.02,
    );
    return s;
  }
  // The ray gives candidates only. Settle a full capsule, rejecting recovery
  // through a ceiling, lateral depenetration and incomplete spatial reads.
  read(world: Pick<SpatialWorld, 'epoch' | 'query'>, cell: number) {
    if (this.columns.has(cell)) return 'ready';
    const { min, pitch, width, top } = this.grid;
    const x = min[0] + (cell % width) * pitch,
      z = min[2] + Math.floor(cell / width) * pitch;
    const { hits, status } = world.query({
      origin: [x, top, z],
      probe: { kind: 'point' },
      path: { kind: 'ground', travel: top - min[1] },
      limit: 16,
      layers: ['terrain', 'bridge', 'structure', 'door', 'model'],
    });
    if (status !== 'hit' && status !== 'miss' && !hits.length) return status;
    const heights: number[] = [];
    for (const h of hits)
      if (h.normal[1] >= this.config.minGroundY) {
        const y = top - h.distance + this.config.radius * (1 / h.normal[1] - 1);
        if (!heights.some((a) => Math.abs(a - y) < 1e-6)) heights.push(y);
      }
    const spans: WalkSpan[] = [];
    for (const y of heights) {
      const { height, radius } = this.config;
      const clearance = world.query({
        origin: [x, y + height / 2 + 1e-6, z],
        probe: { kind: 'capsule', radius, axis: [0, height / 2 - radius, 0] },
        path: { kind: 'cast', direction: [0, -1, 0], travel: 2e-6 },
        limit: 16,
        layers: ['terrain', 'bridge', 'structure', 'door', 'model'],
      });
      if (clearance.status === 'truncated' && clearance.hits.length) continue;
      if (clearance.status !== 'hit' && clearance.status !== 'miss') return clearance.status;
      const floor = clearance.hits[0];
      if (floor && !floor.startOverlap && floor.normal[1] >= this.config.minGroundY)
        spans.push({
          key: cell * 16 + spans.length,
          point: [x, y, z],
          live: true,
          links: new Map(),
        });
    }
    this.columns.set(cell, spans);
    return 'ready';
  }
  link(world: Pick<SpatialWorld, 'epoch' | 'query'>, a: WalkSpan, b: WalkSpan) {
    const cached = a.links.get(b.key);
    if (cached?.to === b) return cached.ok;
    const p = a.point,
      q = b.point;
    if (Math.abs(q[1] - p[1]) > this.config.stepHeight + 1e-6) return false;
    const s = this.probe(world, p, q[0] - p[0], q[2] - p[2]);
    if (s.status !== 'ok' && s.status !== 'blocked') return s.status;
    const ok =
      s.status === 'ok' &&
      s.mode === 'grounded' &&
      Math.hypot(s.position[0] - q[0], s.position[1] - q[1], s.position[2] - q[2]) < 1e-6;
    a.links.set(b.key, { to: b, ok });
    return ok;
  }
  invalidate(changes?: readonly NavigationChange[]) {
    const { width, pitch, min } = this.grid;
    const margin = this.config.radius + pitch;
    const affected = (cell: number) => {
      const x = min[0] + (cell % width) * pitch,
        z = min[2] + Math.floor(cell / width) * pitch;
      return (
        !changes ||
        changes.some(
          (r) =>
            x >= r.min[0] - margin &&
            x <= r.max[0] + margin &&
            z >= r.min[2] - margin &&
            z <= r.max[2] + margin,
        )
      );
    };
    for (const [cell, spans] of this.columns) {
      if (!affected(cell)) continue;
      for (const s of spans) {
        s.live = false;
        s.links.clear();
      }
      this.columns.delete(cell);
    }
    return affected;
  }
}

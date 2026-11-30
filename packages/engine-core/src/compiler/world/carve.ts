import type { WorldSourceUnit } from '../../project/world/contract';
import type { WorldCaveSegment, WorldCompiledCave, WorldRiver, WorldWaterfall } from './contract';
import { sampleGridBilinear } from './noise';

const resolveCavePoint = (
  pt: readonly [number, number, number],
  hasY: boolean,
  heights: Float32Array,
  gridSize: number,
  size: number,
): readonly [number, number, number] => {
  if (hasY) return [pt[0], Math.round(pt[1]), pt[2]];
  const h = Math.round(sampleGridBilinear(heights, gridSize, size, pt[0], pt[2]));
  return [pt[0], h, pt[2]];
};

const clipAxisRange = (
  origin: number,
  delta: number,
  bound: number,
  range: [number, number],
): boolean => {
  if (Math.abs(delta) < 1e-8) return origin >= -bound && origin <= bound;
  const t1 = (-bound - origin) / delta;
  const t2 = (bound - origin) / delta;
  range[0] = Math.max(range[0], Math.min(t1, t2));
  range[1] = Math.min(range[1], Math.max(t1, t2));
  return range[0] <= range[1];
};

const clipLegToWorld = (
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  bound: number,
): readonly [number, number] | null => {
  const range: [number, number] = [0, 1];
  if (!clipAxisRange(a[0], b[0] - a[0], bound, range)) return null;
  if (!clipAxisRange(a[2], b[2] - a[2], bound, range)) return null;
  return range;
};

const lerpPt3 = (
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  t: number,
): readonly [number, number, number] => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];

const sampleCavePathSegments = (
  entrance: readonly [number, number, number],
  waypoints: readonly (readonly [number, number, number])[],
  radius: number,
  size: number,
): WorldCaveSegment[] => {
  const pts = [entrance, ...waypoints];
  const segments: WorldCaveSegment[] = [];
  const bound = size * 0.5 + Math.min(size, radius) + 2;
  let prevEndedInside = false;
  for (let i = 0; i < pts.length - 1; i += 1) {
    const clip = clipLegToWorld(pts[i]!, pts[i + 1]!, bound);
    if (!clip) {
      prevEndedInside = false;
      continue;
    }
    const continuous = segments.length > 0 && prevEndedInside && clip[0] === 0;
    const a = lerpPt3(pts[i]!, pts[i + 1]!, clip[0]);
    const b = lerpPt3(pts[i]!, pts[i + 1]!, clip[1]);
    const dist = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    const steps = Math.min(4096, Math.max(2, Math.ceil(dist / 2)));
    for (let s = continuous ? 1 : 0; s <= steps; s += 1) {
      const [cx, cy, cz] = lerpPt3(a, b, s / steps);
      const floorY = Math.round(cy - radius * 0.45);
      const ceilingY = Math.round(floorY + Math.max(3, radius * 1.4));
      const breakBefore = segments.length > 0 && !continuous && s === 0;
      segments.push({
        center: [cx, cy, cz],
        radius,
        floorY,
        ceilingY,
        ...(breakBefore ? { breakBefore: true } : {}),
      });
    }
    prevEndedInside = clip[1] === 1;
  }
  return segments;
};

const markCavePortalMask = (
  entrance: readonly [number, number, number],
  direction: readonly [number, number],
  radius: number,
  portalMask: Uint8Array,
  heights: Float32Array,
  gridSize: number,
  size: number,
  cellSize: number,
): void => {
  const half = size * 0.5;
  const cx = entrance[0] + direction[0] * radius * 0.5;
  const cz = entrance[2] + direction[1] * radius * 0.5;
  const gx0 = Math.round((cx + half) / cellSize);
  const gz0 = Math.round((cz + half) / cellSize);
  const radCells = Math.max(1, Math.ceil(radius / cellSize));
  const minX = Math.max(0, gx0 - radCells);
  const maxX = Math.min(gridSize - 1, gx0 + radCells);
  const minZ = Math.max(0, gz0 - radCells);
  const maxZ = Math.min(gridSize - 1, gz0 + radCells);
  const floorY = Math.round(entrance[1] - 1);
  for (let nz = minZ; nz <= maxZ; nz += 1) {
    const dz = nz - gz0;
    for (let nx = minX; nx <= maxX; nx += 1) {
      const dx = nx - gx0;
      if (Math.hypot(dx, dz) * cellSize > radius + 0.6) continue;
      const idx = nz * gridSize + nx;
      portalMask[idx] = 1;
      if (heights[idx]! > floorY) heights[idx] = floorY;
    }
  }
};

/** Carves explicit 3D voxel caves and opens portal footprints in the surface grid. */
export const compileCaves = (
  source: WorldSourceUnit,
  heights: Float32Array,
  gridSize: number,
  size: number,
  cellSize: number,
): {
  readonly caves: readonly WorldCompiledCave[];
  readonly cavePortalMask: Uint8Array;
} => {
  const cavePortalMask = new Uint8Array(gridSize * gridSize);
  const caves: WorldCompiledCave[] = [];
  for (const spec of source.caves) {
    const entrance = resolveCavePoint(spec.entrance, spec.hasExplicitY, heights, gridSize, size);
    const waypoints = spec.path.map((p, idx) => {
      const resolved = resolveCavePoint(p.pos, p.hasY, heights, gridSize, size);
      return p.hasY
        ? resolved
        : ([resolved[0], entrance[1] - (idx + 1) * 1.5, resolved[2]] as const);
    });
    const first = waypoints[0] ?? entrance;
    const dx = first[0] - entrance[0];
    const dz = first[2] - entrance[2];
    const dLen = Math.hypot(dx, dz) || 1;
    const direction: readonly [number, number] = [dx / dLen, dz / dLen];
    markCavePortalMask(
      entrance,
      direction,
      spec.radius,
      cavePortalMask,
      heights,
      gridSize,
      size,
      cellSize,
    );
    const segments = sampleCavePathSegments(entrance, waypoints, spec.radius, size);
    const walkableCells = segments.reduce(
      (sum, s) => sum + Math.max(1, Math.round(s.radius * 2)),
      0,
    );
    caves.push({
      name: spec.name,
      kind: spec.kind,
      entrance,
      direction,
      radius: spec.radius,
      segments,
      walkableCells,
    });
  }
  return { caves, cavePortalMask };
};

/** Detects pure geometric waterfalls wherever a compiled river drops >= 4m over a short span. */
export const detectWaterfalls = (rivers: readonly WorldRiver[]): readonly WorldWaterfall[] => {
  const out: WorldWaterfall[] = [];
  for (const r of rivers) {
    let lastIdx = -6;
    for (let i = 0; i + 2 < r.points.length; i += 1) {
      if (i - lastIdx < 5) continue;
      const top = r.points[i]!;
      const bot = r.points[Math.min(r.points.length - 1, i + 3)]!;
      const drop = top[1] - bot[1];
      const horiz = Math.hypot(bot[0] - top[0], bot[2] - top[2]);
      if (drop >= 4 && horiz <= Math.max(8, drop * 1.6)) {
        lastIdx = i;
        const len = Math.max(1e-4, horiz);
        out.push({
          id: `${r.id}_fall_${out.length + 1}`,
          riverId: r.id,
          top,
          bottom: bot,
          width: r.width,
          drop,
          direction: [(bot[0] - top[0]) / len, (bot[2] - top[2]) / len],
        });
      }
    }
  }
  return out;
};

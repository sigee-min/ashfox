import { clamp01 } from '@ashfox/internal-contracts';
import type { WorldProduct } from '../../../../compiler/world/contract';

interface WaterBodySpatialIndex {
  readonly seaIndex: number;
  readonly seaLevel: number;
  readonly waterfalls: readonly {
    readonly index: number;
    readonly ax: number;
    readonly az: number;
    readonly bx: number;
    readonly bz: number;
    readonly halfW: number;
  }[];
  readonly fountains: readonly {
    readonly index: number;
    readonly x: number;
    readonly z: number;
    readonly r: number;
  }[];
  readonly lakes: readonly {
    readonly index: number;
    readonly cx: number;
    readonly cz: number;
    readonly r: number;
    readonly waterLevel: number;
  }[];
  readonly rivers: readonly {
    readonly index: number;
    readonly points: readonly (readonly [number, number, number])[];
    readonly halfW: number;
  }[];
}

const WATER_BODY_INDEX_CACHE = new WeakMap<WorldProduct, WaterBodySpatialIndex>();

const distSqPointSeg2D = (
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number => {
  const dx = bx - ax;
  const dz = bz - az;
  const lenSq = dx * dx + dz * dz;
  if (lenSq <= 1e-8) return (px - ax) * (px - ax) + (pz - az) * (pz - az);
  const t = clamp01(((px - ax) * dx + (pz - az) * dz) / lenSq);
  const qx = ax + dx * t;
  const qz = az + dz * t;
  return (px - qx) * (px - qx) + (pz - qz) * (pz - qz);
};

const getWaterBodyIndex = (product: WorldProduct): WaterBodySpatialIndex => {
  const cached = WATER_BODY_INDEX_CACHE.get(product);
  if (cached) return cached;
  const idToIndex = new Map<string, number>();
  product.water.forEach((w, i) => idToIndex.set(w.id, i));
  const index: WaterBodySpatialIndex = {
    seaIndex: idToIndex.get('sea') ?? -1,
    seaLevel: product.heightfield.seaLevel,
    waterfalls: product.waterfalls
      .filter((wf) => idToIndex.has(wf.id))
      .map((wf) => ({
        index: idToIndex.get(wf.id)!,
        ax: wf.top[0],
        az: wf.top[2],
        bx: wf.bottom[0],
        bz: wf.bottom[2],
        halfW: Math.max(wf.width * 0.5 + 3, 6),
      })),
    fountains: product.source.settlements
      .filter((s) => s.village?.center === 'fountain' && idToIndex.has(`fountain_${s.name}`))
      .map((s) => ({
        index: idToIndex.get(`fountain_${s.name}`)!,
        x: s.at[0],
        z: s.at[1],
        r: 12,
      })),
    lakes: product.lakes
      .filter((l) => idToIndex.has(l.id))
      .map((l) => ({
        index: idToIndex.get(l.id)!,
        cx: l.center[0],
        cz: l.center[1],
        r: l.radius,
        waterLevel: l.waterLevel,
      })),
    rivers: product.rivers
      .filter((r) => idToIndex.has(r.id) && r.points.length > 0)
      .map((r) => ({
        index: idToIndex.get(r.id)!,
        points: r.points,
        halfW: Math.max(r.width * 0.5 + 3, 5),
      })),
  };
  WATER_BODY_INDEX_CACHE.set(product, index);
  return index;
};

/** Classifies a world-space water triangle centroid to its sorted `product.water[]` body index. */
export const resolveWaterBodyIndexAt = (
  product: WorldProduct,
  wx: number,
  wy: number,
  wz: number,
  isCascade: boolean,
  marine: number,
): number => {
  if (product.water.length <= 1) return 0;
  const idx = getWaterBodyIndex(product);
  if (isCascade && idx.waterfalls.length > 0) {
    let bestIdx = -1;
    let bestDistSq = Infinity;
    for (const wf of idx.waterfalls) {
      const dSq = distSqPointSeg2D(wx, wz, wf.ax, wf.az, wf.bx, wf.bz);
      if (dSq <= wf.halfW * wf.halfW && dSq < bestDistSq) {
        bestDistSq = dSq;
        bestIdx = wf.index;
      }
    }
    if (bestIdx >= 0) return bestIdx;
  }
  for (const f of idx.fountains) {
    if (wy > idx.seaLevel + 0.5 && (wx - f.x) ** 2 + (wz - f.z) ** 2 <= f.r * f.r) return f.index;
  }
  let bestLakeIdx = -1;
  let bestLakeDist = Infinity;
  for (const l of idx.lakes) {
    const d = Math.hypot(wx - l.cx, wz - l.cz);
    if (d <= l.r + 4 && Math.abs(wy - l.waterLevel) <= 2.0 && d < bestLakeDist) {
      bestLakeDist = d;
      bestLakeIdx = l.index;
    }
  }
  if (bestLakeIdx >= 0 && !(idx.seaIndex >= 0 && marine >= 0.85)) return bestLakeIdx;
  if (marine < 0.85) {
    let bestRiverIdx = -1;
    let bestRiverDistSq = Infinity;
    for (const r of idx.rivers) {
      let rDistSq = Infinity;
      for (let i = 0; i < r.points.length - 1; i += 1) {
        const a = r.points[i]!;
        const b = r.points[i + 1]!;
        const dSq = distSqPointSeg2D(wx, wz, a[0], a[2], b[0], b[2]);
        if (dSq < rDistSq) rDistSq = dSq;
      }
      if (r.points.length === 1) {
        const p = r.points[0]!;
        rDistSq = (wx - p[0]) ** 2 + (wz - p[2]) ** 2;
      }
      if (rDistSq <= r.halfW * r.halfW && rDistSq < bestRiverDistSq) {
        bestRiverDistSq = rDistSq;
        bestRiverIdx = r.index;
      }
    }
    if (bestRiverIdx >= 0) return bestRiverIdx;
  }
  if (idx.seaIndex >= 0 && (marine >= 0.5 || wy <= idx.seaLevel + 0.35)) return idx.seaIndex;
  if (bestLakeIdx >= 0) return bestLakeIdx;
  return idx.seaIndex >= 0 ? idx.seaIndex : 0;
};

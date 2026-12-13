import { clamp01 } from '@ashfox/internal-contracts';
import { canonicalJsonString } from '../../../../canonicalJson';
import type { WorldProduct } from '../../../../compiler/world/contract';
import type { GreedyMeshBuffers } from './worldBuffer';

type ResolvedWaterBody = WorldProduct['water'][number];

interface WaterBodySpatialIndex {
  readonly distinctLookCount: number;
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

const waterLookKey = (w: ResolvedWaterBody): string => {
  const { id: _id, kind: _kind, preset: _preset, ...look } = w;
  return canonicalJsonString(look);
};

/** Counts the same resolved look groups used for GLB material allocation. */
export const countDistinctWaterLooks = (water: readonly ResolvedWaterBody[]): number =>
  new Set(water.map(waterLookKey)).size;

const buildLookIndexById = (
  water: readonly ResolvedWaterBody[],
): { readonly idToIndex: ReadonlyMap<string, number>; readonly distinctLookCount: number } => {
  const canonicalByKey = new Map<string, number>();
  const idToIndex = new Map<string, number>();
  water.forEach((w, i) => {
    const key = waterLookKey(w);
    let canonical = canonicalByKey.get(key);
    if (canonical === undefined) {
      canonical = i;
      canonicalByKey.set(key, canonical);
    }
    idToIndex.set(w.id, canonical);
  });
  return { idToIndex, distinctLookCount: canonicalByKey.size };
};

const getWaterBodyIndex = (product: WorldProduct): WaterBodySpatialIndex => {
  const cached = WATER_BODY_INDEX_CACHE.get(product);
  if (cached) return cached;
  const { idToIndex, distinctLookCount } = buildLookIndexById(product.water);
  const index: WaterBodySpatialIndex = {
    distinctLookCount,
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

const findWaterfallIndex = (
  waterfalls: WaterBodySpatialIndex['waterfalls'],
  wx: number,
  wz: number,
): number => {
  let bestIdx = -1;
  let bestDistSq = Infinity;
  for (const wf of waterfalls) {
    const dSq = distSqPointSeg2D(wx, wz, wf.ax, wf.az, wf.bx, wf.bz);
    if (dSq <= wf.halfW * wf.halfW && dSq < bestDistSq) {
      bestDistSq = dSq;
      bestIdx = wf.index;
    }
  }
  return bestIdx;
};

const findFountainIndex = (
  fountains: WaterBodySpatialIndex['fountains'],
  seaLevel: number,
  wx: number,
  wy: number,
  wz: number,
): number => {
  if (wy <= seaLevel + 0.5) return -1;
  for (const f of fountains) {
    if ((wx - f.x) ** 2 + (wz - f.z) ** 2 <= f.r * f.r) return f.index;
  }
  return -1;
};

const findLakeIndex = (
  lakes: WaterBodySpatialIndex['lakes'],
  wx: number,
  wy: number,
  wz: number,
): number => {
  let bestIdx = -1;
  let bestDist = Infinity;
  for (const l of lakes) {
    const d = Math.hypot(wx - l.cx, wz - l.cz);
    if (d <= l.r + 4 && Math.abs(wy - l.waterLevel) <= 2.0 && d < bestDist) {
      bestDist = d;
      bestIdx = l.index;
    }
  }
  return bestIdx;
};

const minRiverDistSq = (
  points: readonly (readonly [number, number, number])[],
  wx: number,
  wz: number,
): number => {
  if (points.length === 1) {
    const p = points[0]!;
    return (wx - p[0]) ** 2 + (wz - p[2]) ** 2;
  }
  let best = Infinity;
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i]!;
    const b = points[i + 1]!;
    const dSq = distSqPointSeg2D(wx, wz, a[0], a[2], b[0], b[2]);
    if (dSq < best) best = dSq;
  }
  return best;
};

const findRiverIndex = (
  rivers: WaterBodySpatialIndex['rivers'],
  wx: number,
  wz: number,
): number => {
  let bestIdx = -1;
  let bestDistSq = Infinity;
  for (const r of rivers) {
    const rDistSq = minRiverDistSq(r.points, wx, wz);
    if (rDistSq <= r.halfW * r.halfW && rDistSq < bestDistSq) {
      bestDistSq = rDistSq;
      bestIdx = r.index;
    }
  }
  return bestIdx;
};

const resolveFreshwaterIndex = (
  idx: WaterBodySpatialIndex,
  wx: number,
  wy: number,
  wz: number,
  isCascade: boolean,
  marine: number,
  bestLakeIdx: number,
): number => {
  if (isCascade) {
    const wfIdx = findWaterfallIndex(idx.waterfalls, wx, wz);
    if (wfIdx >= 0) return wfIdx;
  }
  const fountainIdx = findFountainIndex(idx.fountains, idx.seaLevel, wx, wy, wz);
  if (fountainIdx >= 0) return fountainIdx;
  const strongMarine = idx.seaIndex >= 0 && marine >= 0.85;
  if (bestLakeIdx >= 0 && !strongMarine) return bestLakeIdx;
  return marine < 0.85 ? findRiverIndex(idx.rivers, wx, wz) : -1;
};

/** Returns true when `product.water` contains at least two distinct resolved water looks. */
export const hasDistinctWaterLooks = (product: WorldProduct): boolean =>
  product.water.length > 1 && getWaterBodyIndex(product).distinctLookCount > 1;

/** Classifies a world-space water triangle centroid to its canonical look `product.water[]` index. */
const resolveWaterBodyIndexAt = (
  product: WorldProduct,
  wx: number,
  wy: number,
  wz: number,
  isCascade: boolean,
  marine: number,
): number => {
  if (product.water.length <= 1) return 0;
  const idx = getWaterBodyIndex(product);
  if (idx.distinctLookCount <= 1) return 0;
  const bestLakeIdx = findLakeIndex(idx.lakes, wx, wy, wz);
  const freshIdx = resolveFreshwaterIndex(idx, wx, wy, wz, isCascade, marine, bestLakeIdx);
  if (freshIdx >= 0) return freshIdx;
  if (idx.seaIndex >= 0 && (marine >= 0.5 || wy <= idx.seaLevel + 0.35)) return idx.seaIndex;
  return bestLakeIdx >= 0 ? bestLakeIdx : Math.max(idx.seaIndex, 0);
};

const triangleMarineFraction = (
  depth: readonly number[] | undefined,
  vertCount: number,
  a: number,
  b: number,
  c: number,
): number => {
  if (!depth || depth.length < vertCount) return 0;
  const frac = (i: number): number => (depth[i]! > 0 ? depth[i]! - Math.floor(depth[i]!) : 0);
  return (frac(a) + frac(b) + frac(c)) / 3;
};

/** Classifies a water mesh triangle `(a, b, c)` to its canonical look `product.water[]` index. */
export const resolveTriangleWaterBody = (
  buf: GreedyMeshBuffers,
  product: WorldProduct,
  a: number,
  b: number,
  c: number,
  isCasc: boolean,
  vertCount: number,
): number => {
  const cx = (buf.positions[a * 3]! + buf.positions[b * 3]! + buf.positions[c * 3]!) / 3;
  const cy =
    (buf.positions[a * 3 + 1]! + buf.positions[b * 3 + 1]! + buf.positions[c * 3 + 1]!) / 3;
  const cz =
    (buf.positions[a * 3 + 2]! + buf.positions[b * 3 + 2]! + buf.positions[c * 3 + 2]!) / 3;
  const marine = triangleMarineFraction(buf.depth, vertCount, a, b, c);
  return resolveWaterBodyIndexAt(product, cx, cy, cz, isCasc, marine);
};

/** Motion is sampled before choosing a triangle material. The continuous
 * estuary field interpolates the two physical regimes at the same XYZ. */
export const sampleWaterMotion = (
  product: WorldProduct,
  x: number,
  y: number,
  z: number,
  marine: number,
) => {
  const bodies = product.water;
  const idx = getWaterBodyIndex(product);
  const sea = bodies[idx.seaIndex];
  const offshore = sea && Math.max(Math.abs(x), Math.abs(z)) > product.heightfield.size / 2;
  const fresh = offshore ? sea : bodies[resolveWaterBodyIndexAt(product, x, y, z, false, 0)];
  // Large inland lakes use the swell kernel but retain their own motion.
  const weight = sea && (fresh?.kind === 'stream' || fresh?.kind === 'river') ? marine : 0;
  const blend = (key: 'waveScale' | 'choppiness' | 'flowSpeedScale', neutral: number) =>
    (fresh?.[key] ?? neutral) * (1 - weight) + (sea?.[key] ?? neutral) * weight;
  return [blend('waveScale', 1), blend('choppiness', 0.35), blend('flowSpeedScale', 1)] as const;
};

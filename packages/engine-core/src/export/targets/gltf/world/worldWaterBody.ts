import { clamp01 } from '@ashfox/internal-contracts';
import { canonicalJsonString } from '../../../../canonicalJson';
import type { WorldProduct } from '../../../../compiler/world/contract';
import { radiusBounds, WorldBoundsIndex } from '../../../../compiler/world/spatialBins';
import type { GreedyMeshBuffers } from './worldBuffer';

type ResolvedWaterBody = WorldProduct['water'][number];

type Point = readonly [number, number, number];
type Feature = { readonly index: number } & (
  | {
      readonly kind: 'waterfall' | 'river';
      readonly a: Point;
      readonly b: Point;
      readonly halfW: number;
    }
  | { readonly kind: typeof FOUNTAIN; readonly x: number; readonly z: number }
  | { readonly kind: 'lake'; readonly lake: WorldProduct['lakes'][number] }
);
const FOUNTAIN = 'fountain';
const FOUNTAIN_RADIUS = 12;
const LAKE_MARGIN = 4;
// Include hits rounded onto an edge by the exact distance calculation.
const SLACK = 1e-6;

interface WaterBodySpatialIndex {
  readonly distinctLookCount: number;
  readonly seaIndex: number;
  readonly seaLevel: number;
  readonly features: WorldBoundsIndex<Feature>;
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

const addSegment = (
  features: WorldBoundsIndex<Feature>,
  kind: 'waterfall' | 'river',
  index: number,
  a: Point,
  b: Point,
  halfW: number,
) => {
  const pad = halfW + SLACK;
  features.add(
    {
      minX: Math.min(a[0], b[0]) - pad,
      maxX: Math.max(a[0], b[0]) + pad,
      minZ: Math.min(a[2], b[2]) - pad,
      maxZ: Math.max(a[2], b[2]) + pad,
    },
    { kind, index, a, b, halfW },
  );
};

const indexRivers = (
  features: WorldBoundsIndex<Feature>,
  rivers: WorldProduct['rivers'],
  ids: ReadonlyMap<string, number>,
) => {
  for (const river of rivers) {
    const index = ids.get(river.id);
    if (index === undefined) continue;
    const { points, width } = river;
    const halfW = Math.max(width * 0.5 + 3, 5);
    if (points.length === 1) addSegment(features, 'river', index, points[0]!, points[0]!, halfW);
    for (let i = 1; i < points.length; i++) {
      addSegment(features, 'river', index, points[i - 1]!, points[i]!, halfW);
    }
  }
};

// WorldBoundsIndex returns candidates in insertion order, even across size tiers.
// Insert by precedence, retaining source order within each class for distance ties.
const indexFeatures = (product: WorldProduct, ids: ReadonlyMap<string, number>) => {
  const features = new WorldBoundsIndex<Feature>();
  for (const wf of product.waterfalls) {
    const index = ids.get(wf.id);
    if (index !== undefined)
      addSegment(features, 'waterfall', index, wf.top, wf.bottom, Math.max(wf.width * 0.5 + 3, 6));
  }
  for (const s of product.source.settlements) {
    const index = ids.get(`fountain_${s.name}`);
    if (index === undefined || s.village?.center !== FOUNTAIN) continue;
    const [x, z] = s.at;
    features.add(radiusBounds(x, z, FOUNTAIN_RADIUS + SLACK), { kind: FOUNTAIN, index, x, z });
  }
  for (const lake of product.lakes) {
    const index = ids.get(lake.id);
    if (index !== undefined)
      features.add(radiusBounds(...lake.center, lake.radius + LAKE_MARGIN + SLACK), {
        kind: 'lake',
        index,
        lake,
      });
  }
  indexRivers(features, product.rivers, ids);
  return features;
};

const getWaterBodyIndex = (product: WorldProduct): WaterBodySpatialIndex => {
  const cached = WATER_BODY_INDEX_CACHE.get(product);
  if (cached) return cached;
  const { idToIndex, distinctLookCount } = buildLookIndexById(product.water);
  const index: WaterBodySpatialIndex = {
    distinctLookCount,
    seaIndex: idToIndex.get('sea') ?? -1,
    seaLevel: product.heightfield.seaLevel,
    features:
      distinctLookCount > 1 ? indexFeatures(product, idToIndex) : new WorldBoundsIndex<Feature>(),
  };
  WATER_BODY_INDEX_CACHE.set(product, index);
  return index;
};

const lakeDistance = (
  lake: WorldProduct['lakes'][number],
  x: number,
  y: number,
  z: number,
  strongMarine: boolean,
) => {
  if (strongMarine || Math.abs(y - lake.waterLevel) > 2) return Infinity;
  const d = Math.hypot(x - lake.center[0], z - lake.center[1]);
  return d <= lake.radius + LAKE_MARGIN ? d : Infinity;
};

const featureDistance = (
  f: Feature,
  x: number,
  y: number,
  z: number,
  isCascade: boolean,
  marine: number,
  idx: WaterBodySpatialIndex,
): number => {
  switch (f.kind) {
    case FOUNTAIN:
      return y > idx.seaLevel + 0.5 && (x - f.x) ** 2 + (z - f.z) ** 2 <= FOUNTAIN_RADIUS ** 2
        ? 0
        : Infinity;
    case 'lake': {
      return lakeDistance(f.lake, x, y, z, idx.seaIndex >= 0 && marine >= 0.85);
    }
    case 'river':
    case 'waterfall': {
      if (f.kind === 'river' ? marine >= 0.85 : !isCascade) return Infinity;
      const d = distSqPointSeg2D(x, z, f.a[0], f.a[2], f.b[0], f.b[2]);
      return d <= f.halfW * f.halfW ? d : Infinity;
    }
  }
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
  let best: Feature | undefined;
  let distance = Infinity;
  for (const { value } of idx.features.query(radiusBounds(wx, wz, 0))) {
    if (best && best.kind !== value.kind) break;
    const d = featureDistance(value, wx, wy, wz, isCascade, marine, idx);
    if (d < distance) {
      best = value;
      distance = d;
      if (d === 0) break;
    }
  }
  return best?.index ?? Math.max(idx.seaIndex, 0);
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

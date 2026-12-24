import { canonicalJsonString } from '../../../../canonicalJson';
import type { WorldProduct } from '../../../../compiler/world/contract';
import { radiusBounds, WorldBoundsIndex } from '../../../../compiler/world/spatialBins';
import { distToSegment2d } from '../../../../compiler/world/village/contract';
import { WORLD_WATER_TUNING } from '../../../../../../library/sdk/spec/water';
import type { GreedyMeshBuffers } from './worldBuffer';
import type { WaterBodyMaterialPlan, WaterBodySlice, WaterMotion } from './worldWaterLook';
import { waterPlanarUvs } from './waterUv';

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
      const d = distToSegment2d([x, z], [f.a[0], f.a[2]], [f.b[0], f.b[2]]);
      return d <= f.halfW ? d : Infinity;
    }
  }
};

/** Returns true when `product.water` contains at least two distinct resolved water looks. */
const hasDistinctWaterLooks = (product: WorldProduct): boolean =>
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
const resolveTriangleWaterBody = (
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
 * estuary field interpolates the two physical themes at the same XYZ. */
const sampleWaterMotion = (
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
  const blend = (
    key: 'waveLengthM' | 'waveAmplitudeM' | 'waveSteepness' | 'rippleSlope',
    neutral: number,
  ) => (fresh?.[key] ?? neutral) * (1 - weight) + (sea?.[key] ?? neutral) * weight;
  return [
    blend('waveLengthM', WORLD_WATER_TUNING.defaultWaveLengthM),
    blend('waveAmplitudeM', WORLD_WATER_TUNING.defaultWaveAmplitudeM),
    blend('waveSteepness', WORLD_WATER_TUNING.defaultWaveSteepness),
    blend('rippleSlope', WORLD_WATER_TUNING.defaultRippleSlope),
  ] as const;
};

const emptyWaterSlice = (
  hasCascade: boolean,
  hasSkyAccess: boolean,
  hasSkyExposure: boolean,
): GreedyMeshBuffers => ({
  positions: [],
  normals: [],
  uvs: [],
  uv1: [],
  depth: [],
  ...(hasCascade ? { cascade: [] } : {}),
  ...(hasSkyAccess ? { skyAccess: [] } : {}),
  ...(hasSkyExposure ? { skyExposure: [] } : {}),
  colors: [],
  indices: [],
});

const copyWaterVertex = (
  src: GreedyMeshBuffers,
  dst: GreedyMeshBuffers,
  uvs: readonly number[],
  srcIdx: number,
  remap: Map<number, number>,
): number => {
  const existing = remap.get(srcIdx);
  if (existing !== undefined) return existing;
  const next = dst.positions.length / 3;
  remap.set(srcIdx, next);
  const i3 = srcIdx * 3;
  const i2 = srcIdx * 2;
  dst.positions.push(src.positions[i3]!, src.positions[i3 + 1]!, src.positions[i3 + 2]!);
  dst.normals.push(src.normals[i3]!, src.normals[i3 + 1]!, src.normals[i3 + 2]!);
  dst.uvs.push(uvs[i2]!, uvs[i2 + 1]!);
  if (src.uv1 && src.uv1.length > i2 + 1) dst.uv1!.push(src.uv1[i2]!, src.uv1[i2 + 1]!);
  if (src.depth && src.depth.length > srcIdx) dst.depth!.push(src.depth[srcIdx]!);
  if (dst.cascade && src.cascade && src.cascade.length > i3 + 2) {
    dst.cascade.push(src.cascade[i3]!, src.cascade[i3 + 1]!, src.cascade[i3 + 2]!);
  }
  if (dst.skyAccess) {
    dst.skyAccess.push(
      src.skyAccess && src.skyAccess.length > srcIdx ? src.skyAccess[srcIdx]! : 1.0,
    );
  }
  if (dst.skyExposure) {
    dst.skyExposure.push(
      src.skyExposure && src.skyExposure.length > srcIdx ? src.skyExposure[srcIdx]! : 1.0,
    );
  }
  return next;
};

/** Returns true when a water buffer contains parabolic crest or waterfall manifold triangles. */
const hasWaterCascadeGeometry = (buf: GreedyMeshBuffers | null | undefined): boolean => {
  const cascade = buf?.cascade;
  if (!buf || !cascade || cascade.length < buf.positions.length) return false;
  for (let i = 1; i < cascade.length; i += 3) {
    if (cascade[i]! > 0.05) return true;
  }
  return false;
};

const isCascadeTriangle = (
  cascade: readonly number[],
  a: number,
  b: number,
  c: number,
): boolean => {
  const th = 0.05;
  return cascade[a * 3 + 1]! > th || cascade[b * 3 + 1]! > th || cascade[c * 3 + 1]! > th;
};

interface WaterBodyBucket extends Omit<WaterBodySlice, 'motion'> {
  readonly map: Map<number, number>;
}

const getOrCreateWaterBucket = (
  buckets: Map<number, WaterBodyBucket>,
  bodyIndex: number,
  isCascade: boolean,
  hasCascadeAttribute: boolean,
  hasSky: boolean,
  hasExp: boolean,
): WaterBodyBucket => {
  const key = bodyIndex * 2 + Number(isCascade);
  let bucket = buckets.get(key);
  if (!bucket) {
    bucket = {
      bodyIndex,
      isCascade,
      buf: emptyWaterSlice(hasCascadeAttribute, hasSky, hasExp),
      map: new Map(),
    };
    buckets.set(key, bucket);
  }
  return bucket;
};

/**
 * Batches chunk and horizon triangles by canonical look and sidedness so closed cascades
 * keep back-face culling even when they share a look with surface water.
 */
export const splitWaterBuffersByBody = (
  buf: GreedyMeshBuffers | null | undefined,
  product?: WorldProduct,
): readonly WaterBodySlice[] => {
  if (!buf || buf.indices.length === 0) return [];
  const motion: WaterMotion | undefined = product
    ? (x, y, z, marine) => sampleWaterMotion(product, x, y, z, marine)
    : undefined;
  const lookProduct = product && hasDistinctWaterLooks(product) ? product : undefined;
  const hasCasc = hasWaterCascadeGeometry(buf);
  if (!lookProduct && !hasCasc) return [{ motion, bodyIndex: 0, isCascade: false, buf }];
  const hasCascAttr = Boolean(buf.cascade && buf.cascade.length === buf.positions.length);
  const uvs = waterPlanarUvs(buf.positions, buf.normals, buf.uvs);
  const vertCount = buf.positions.length / 3;
  const hasSky = Boolean(buf.skyAccess && buf.skyAccess.some((v) => v < 0.999));
  const hasExp = Boolean(buf.skyExposure && buf.skyExposure.some((v) => v < 0.999));
  const buckets = new Map<number, WaterBodyBucket>();
  for (let t = 0; t < buf.indices.length; t += 3) {
    const [a, b, c] = [buf.indices[t]!, buf.indices[t + 1]!, buf.indices[t + 2]!];
    const isCasc = hasCasc && isCascadeTriangle(buf.cascade!, a, b, c);
    const bodyIndex = lookProduct
      ? resolveTriangleWaterBody(buf, lookProduct, a, b, c, isCasc, vertCount)
      : 0;
    const bucket = getOrCreateWaterBucket(buckets, bodyIndex, isCasc, hasCascAttr, hasSky, hasExp);
    bucket.buf.indices.push(
      copyWaterVertex(buf, bucket.buf, uvs, a, bucket.map),
      copyWaterVertex(buf, bucket.buf, uvs, b, bucket.map),
      copyWaterVertex(buf, bucket.buf, uvs, c, bucket.map),
    );
  }
  return [...buckets.entries()]
    .sort((x, y) => x[0] - y[0])
    .map(([, v]) => ({
      motion,
      bodyIndex: v.bodyIndex,
      isCascade: v.isCascade,
      buf: v.buf,
    }));
};

/** Summarizes unique water bodies and surface/cascade usage across LOD slices in sorted order. */
export const collectWaterBodyMaterialPlans = (
  sliceGroups: readonly (readonly WaterBodySlice[])[],
): readonly WaterBodyMaterialPlan[] => {
  const map = new Map<number, { hasSurface: boolean; hasCascade: boolean }>();
  for (const slices of sliceGroups) {
    for (const s of slices) {
      const cur = map.get(s.bodyIndex) ?? {
        hasSurface: false,
        hasCascade: false,
      };
      if (s.isCascade) cur.hasCascade = true;
      else cur.hasSurface = true;
      map.set(s.bodyIndex, cur);
    }
  }
  return [...map.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([bodyIndex, flags]) => ({ bodyIndex, ...flags }));
};

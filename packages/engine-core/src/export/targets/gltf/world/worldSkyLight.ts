import { clamp, clamp01, smoothstep } from '@ashfox/internal-contracts';
import type { WorldProduct } from '../../../../compiler/world/contract';
import { sampleGridBilinear } from '../../../../compiler/world/noise';
import { classifyPropAsset } from './worldPropShapes';

interface TreeCanopyItem {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly radius: number;
  readonly topY: number;
}

interface BuildingFootprintBox {
  readonly cx: number;
  readonly cz: number;
  readonly hx: number;
  readonly hz: number;
  readonly cos: number;
  readonly sin: number;
  readonly bottomY: number;
  readonly topY: number;
  readonly sealTopY: number;
  readonly opaqueInterior: boolean;
}

interface SkyOcclusionCache {
  readonly cellSizeM: number;
  readonly treeBuckets: ReadonlyMap<number, readonly TreeCanopyItem[]>;
  readonly buildings: readonly BuildingFootprintBox[];
  readonly maxTreeRadius: number;
}

const SKY_CACHE = new WeakMap<WorldProduct, SkyOcclusionCache>();
const BUCKET_M = 12;

const bucketKey = (bx: number, bz: number): number => ((bx + 4096) << 14) | (bz + 4096);

const treeCanopySpec = (
  asset: string,
  scale: number,
): { radius: number; height: number } | null => {
  const sp = classifyPropAsset(asset).species;
  if (sp === 'broadleaf') return { radius: 3.1 * scale, height: 6.4 * scale };
  if (sp === 'conifer') return { radius: 2.3 * scale, height: 7.2 * scale };
  if (sp === 'palm') return { radius: 2.6 * scale, height: 6.2 * scale };
  if (sp === 'shrub') return { radius: 1.15 * scale, height: 1.8 * scale };
  return null;
};

const collectTreeBuckets = (
  product: WorldProduct,
): {
  readonly buckets: ReadonlyMap<number, readonly TreeCanopyItem[]>;
  readonly maxRadius: number;
} => {
  const buckets = new Map<number, TreeCanopyItem[]>();
  let maxRadius = 0;
  for (const s of product.scatters) {
    const spec = treeCanopySpec(s.asset, s.scale);
    if (!spec) continue;
    maxRadius = Math.max(maxRadius, spec.radius * 1.25);
    const bx = Math.floor(s.position[0] / BUCKET_M);
    const bz = Math.floor(s.position[2] / BUCKET_M);
    const k = bucketKey(bx, bz);
    const list = buckets.get(k) ?? [];
    list.push({
      x: s.position[0],
      y: s.position[1],
      z: s.position[2],
      radius: spec.radius,
      topY: s.position[1] + spec.height,
    });
    buckets.set(k, list);
  }
  return { buckets, maxRadius };
};

const placementToFootprintBox = (
  p: WorldProduct['settlements'][number]['placements'][number],
  pl: NonNullable<WorldProduct['settlements'][number]['village']>['plinths'][number] | undefined,
): BuildingFootprintBox => {
  const rad = ((p.facingDeg ?? 0) * Math.PI) / 180;
  const fp = pl ? pl.footprint : p.footprint;
  const topRef = pl ? pl.topY : p.padElevation;
  return {
    cx: pl ? pl.center[0] : p.position[0],
    cz: pl ? pl.center[1] : p.position[2],
    hx: fp[0] * 0.5,
    hz: fp[1] * 0.5,
    cos: Math.cos(rad),
    sin: Math.sin(rad),
    bottomY: pl ? pl.bottomY : p.padElevation - 2,
    topY: topRef + 7,
    sealTopY: pl ? pl.topY : p.padElevation + 0.25,
    opaqueInterior: !(pl?.hasBasement || (p.subterraneanVolumes?.length ?? 0) > 0),
  };
};

const synthToFootprintBox = (
  sb: NonNullable<
    NonNullable<WorldProduct['settlements'][number]['village']>['synthBuildings']
  >[number],
): BuildingFootprintBox => {
  const rad = ((sb.facingDeg ?? 0) * Math.PI) / 180;
  return {
    cx: sb.position[0],
    cz: sb.position[2],
    hx: sb.footprint[0] * 0.5,
    hz: sb.footprint[1] * 0.5,
    cos: Math.cos(rad),
    sin: Math.sin(rad),
    bottomY: sb.bottomY,
    topY: sb.baseY + sb.heightM,
    sealTopY: sb.baseY + 0.25,
    opaqueInterior: true,
  };
};

const pushSettlementFootprints = (
  settlement: WorldProduct['settlements'][number],
  boxes: BuildingFootprintBox[],
): void => {
  const plinthByAlias = new Map(
    (settlement.village?.plinths ?? []).map((pl) => [pl.alias, pl] as const),
  );
  for (const p of settlement.placements)
    boxes.push(placementToFootprintBox(p, plinthByAlias.get(p.alias)));
  for (const sb of settlement.village?.synthBuildings ?? []) boxes.push(synthToFootprintBox(sb));
};

const collectBuildingFootprints = (product: WorldProduct): readonly BuildingFootprintBox[] => {
  const boxes: BuildingFootprintBox[] = [];
  for (const s of product.settlements) pushSettlementFootprints(s, boxes);
  return boxes;
};

const getSkyOcclusionCache = (product: WorldProduct): SkyOcclusionCache => {
  const hit = SKY_CACHE.get(product);
  if (hit) return hit;
  const trees = collectTreeBuckets(product);
  const cache: SkyOcclusionCache = {
    cellSizeM: BUCKET_M,
    treeBuckets: trees.buckets,
    maxTreeRadius: trees.maxRadius,
    buildings: collectBuildingFootprints(product),
  };
  SKY_CACHE.set(product, cache);
  return cache;
};

/** Computes local signed distance (m) outside an oriented 2D building box (`<= 0` when inside). */
const distanceToBuildingBox2d = (box: BuildingFootprintBox, wx: number, wz: number): number => {
  const dx = wx - box.cx;
  const dz = wz - box.cz;
  const lx = Math.abs(box.cos * dx - box.sin * dz) - box.hx;
  const lz = Math.abs(box.sin * dx + box.cos * dz) - box.hz;
  return Math.hypot(Math.max(0, lx), Math.max(0, lz)) + Math.min(0, Math.max(lx, lz));
};

const HORIZON_DIRS_8: readonly (readonly [number, number])[] = Array.from({ length: 8 }, (_, k) => [
  Math.cos((k * Math.PI) / 4),
  Math.sin((k * Math.PI) / 4),
]);

const sampleOccluderTopY = (
  hf: WorldProduct['heightfield'],
  buildings: readonly BuildingFootprintBox[],
  wx: number,
  wz: number,
): number => {
  let maxTop = sampleGridBilinear(hf.heights, hf.gridSize, hf.size, wx, wz);
  for (let i = 0; i < buildings.length; i += 1) {
    const b = buildings[i]!;
    if (b.topY > maxTop && distanceToBuildingBox2d(b, wx, wz) <= 0.5) maxTop = b.topY;
  }
  return maxTop;
};

/** 8-direction medium-scale (`4m` & `10m`) horizon elevation sky-aperture openness `[0.25..1.0]`. */
const sampleHorizonSkyAperture = (
  hf: WorldProduct['heightfield'],
  buildings: readonly BuildingFootprintBox[],
  wx: number,
  wz: number,
  y: number,
): number => {
  let sumOpen = 0;
  for (let i = 0; i < HORIZON_DIRS_8.length; i += 1) {
    const [dx, dz] = HORIZON_DIRS_8[i]!;
    const e4 = Math.max(0, sampleOccluderTopY(hf, buildings, wx + dx * 4, wz + dz * 4) - y) / 4;
    const e10 = Math.max(0, sampleOccluderTopY(hf, buildings, wx + dx * 10, wz + dz * 10) - y) / 10;
    const maxSlope = Math.max(e4, e10);
    const sinElev = maxSlope / Math.hypot(1, maxSlope);
    sumOpen += clamp(1 - sinElev * 0.72, 0.25, 1);
  }
  return sumOpen / HORIZON_DIRS_8.length;
};

/** Returns building footprint occlusion (`[0.48..1.0]`) for eaves/foundation contact shadowing. */
const sampleBuildingEavesOcclusion = (
  buildings: readonly BuildingFootprintBox[],
  wx: number,
  wz: number,
  y: number,
): number => {
  let occ = 1;
  for (let i = 0; i < buildings.length; i += 1) {
    const b = buildings[i]!;
    if (y > b.topY) continue;
    const dist = distanceToBuildingBox2d(b, wx, wz);
    if (dist > 2.2) continue;
    // Contact shadow under eaves (`<= 0.7m` -> `0.48..0.60`, outer eaves drip to `0.72..1.0`).
    const f = smoothstep(-0.2, 2.2, dist);
    const localOcc = 0.48 + 0.52 * f;
    if (localOcc < occ) occ = localOcc;
  }
  return occ;
};

const minBucketCanopyOcc = (
  list: readonly TreeCanopyItem[],
  wx: number,
  wz: number,
  y: number,
  occ: number,
): number => {
  let best = occ;
  for (const t of list) {
    if (y > t.topY) continue;
    const r = Math.hypot(wx - t.x, wz - t.z);
    const outer = t.radius * 1.2;
    if (r >= outer) continue;
    const f = smoothstep(0, outer, r);
    const pool = 0.55 + 0.23 * f + 0.22 * f * f;
    if (pool < best) best = pool;
  }
  return best;
};

/** Returns tree canopy skylight occlusion pool (`[0.55..0.78]` directly under crowns, `1.0` open). */
const sampleCanopyOcclusion = (
  cache: SkyOcclusionCache,
  wx: number,
  wz: number,
  y: number,
): number => {
  if (cache.maxTreeRadius <= 0) return 1;
  const reach = Math.ceil(cache.maxTreeRadius / BUCKET_M);
  const [cx, cz] = [Math.floor(wx / BUCKET_M), Math.floor(wz / BUCKET_M)];
  let occ = 1;
  for (let bz = cz - reach; bz <= cz + reach; bz += 1) {
    for (let bx = cx - reach; bx <= cx + reach; bx += 1) {
      const list = cache.treeBuckets.get(bucketKey(bx, bz));
      if (list) occ = minBucketCanopyOcc(list, wx, wz, y, occ);
    }
  }
  return occ;
};

/** Returns true when `(wx, wz, h)` is strictly inside an opaque building/plinth footprint volume. */
export const isBuriedUnderBuildingPlinth = (
  product: WorldProduct,
  wx: number,
  wz: number,
  h: number,
): boolean => isBuriedInsideBuildingFootprint(product, wx, wz, h, 0.65, false);

/** Returns true when `(wx, wz, h)` is `>= insetM` inside a sealed non-basement building footprint. */
export const isBuriedInsideBuildingFootprint = (
  product: WorldProduct,
  wx: number,
  wz: number,
  h: number,
  insetM = 1.0,
  sealedOnly = true,
): boolean => {
  const { buildings } = getSkyOcclusionCache(product);
  for (let i = 0; i < buildings.length; i += 1) {
    const b = buildings[i]!;
    if (sealedOnly && !b.opaqueInterior) continue;
    if (
      h >= b.bottomY - 0.5 &&
      h <= b.sealTopY + 0.25 &&
      distanceToBuildingBox2d(b, wx, wz) <= -insetM
    ) {
      return true;
    }
  }
  return false;
};

/** Evaluates combined multi-scale baked skylight `[0.22..1.0]` (`4m/10m` horizon + canopy + eaves). */
export const sampleColumnSkyLight = (
  product: WorldProduct,
  gridIdx: number,
  wx: number,
  wz: number,
  y: number,
): number => {
  const hf = product.heightfield;
  const horizonSky = hf.skylight && gridIdx < hf.skylight.length ? hf.skylight[gridIdx]! : 1;
  const cache = getSkyOcclusionCache(product);
  const apertureOcc = sampleHorizonSkyAperture(hf, cache.buildings, wx, wz, y);
  const canopyOcc = sampleCanopyOcclusion(cache, wx, wz, y);
  const eavesOcc = sampleBuildingEavesOcclusion(cache.buildings, wx, wz, y);
  return clamp01(Math.max(0.22, horizonSky * apertureOcc * canopyOcc * eavesOcc));
};

const isPointInsideCave = (
  cave: WorldProduct['caves'][number],
  wx: number,
  wy: number,
  wz: number,
): boolean =>
  cave.segments.some(
    (s) =>
      wy <= s.ceilingY + 0.35 && Math.hypot(wx - s.center[0], wz - s.center[2]) <= s.radius + 1.2,
  );

const minCaveOpeningDist = (
  caves: WorldProduct['caves'],
  wx: number,
  wy: number,
  wz: number,
): number => {
  let best = Infinity;
  for (const c of caves) {
    for (const op of c.openings) {
      const dRim = Math.max(
        0,
        Math.hypot(wx - op.position[0], wy - op.position[1], wz - op.position[2]) - op.radius,
      );
      if (dRim < best) best = dRim;
    }
  }
  return best;
};

/**
 * Computes exact 3D portal & skylight optical attenuation:
 * `vSkyAccess = clamp(exp(-distFromOpening / 11.0), 0.03, 1.0)` when subterranean, else `1.0`.
 */
export const computePointSkyAccess = (
  product: WorldProduct,
  wx: number,
  wy: number,
  wz: number,
  forceSubterranean = false,
): number => {
  const caves = product.caves;
  if (!forceSubterranean && caves.length === 0) return 1.0;
  const inSub = forceSubterranean || caves.some((c) => isPointInsideCave(c, wx, wy, wz));
  if (!inSub) return 1.0;
  const bestDist = minCaveOpeningDist(caves, wx, wy, wz);
  if (!Number.isFinite(bestDist)) return 0.03;
  return clamp(Math.exp(-bestDist / 11.0), 0.03, 1.0);
};

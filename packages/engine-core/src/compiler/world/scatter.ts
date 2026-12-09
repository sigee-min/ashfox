import { clamp01 } from '@ashfox/internal-contracts';
import { createMulberry32 } from '../../math/rng';
import type {
  WorldScatterAvoid,
  WorldScatterSpec,
  WorldSourceUnit,
} from '../../project/world/contract';
import { climateAt } from './biome';
import {
  WORLD_BIOME_IDS,
  type WorldBiomeId,
  type WorldCompiledCave,
  type WorldCompiledRoad,
  type WorldCompiledSettlement,
  type WorldLandUseMask,
  type WorldScatterInstance,
} from './contract';
import { distToPlacementBox } from './footprint';
import { isVillageOrBuildingLandUse, landUseAt, scatterPropRadius } from './landUse';
import { hash2d, sampleVoxelColumnElevation } from './noise';
import {
  classifyTreeAsset,
  isTreeAsset,
  pickTreePaletteSpecies,
  type TreeSpeciesId,
} from './treeCatalog';

const distToPolyline = (
  px: number,
  pz: number,
  pts: readonly (readonly [number, number, number])[],
): number => {
  let best = Infinity;
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    const vx = b[0] - a[0];
    const vz = b[2] - a[2];
    const len2 = vx * vx + vz * vz;
    const t = len2 > 1e-6 ? clamp01(((px - a[0]) * vx + (pz - a[2]) * vz) / len2) : 0;
    best = Math.min(best, Math.hypot(px - (a[0] + vx * t), pz - (a[2] + vz * t)));
  }
  return best;
};

const hitsAvoidedPath = (
  wx: number,
  wz: number,
  avoid: readonly WorldScatterAvoid[],
  roads: readonly WorldCompiledRoad[],
): boolean => {
  const checkRoad = avoid.includes('roads');
  const checkRoute = avoid.includes('routes');
  if (!checkRoad && !checkRoute) return false;
  return roads.some(
    (r) =>
      ((checkRoad && r.kind === 'road') || (checkRoute && r.kind === 'route')) &&
      distToPolyline(wx, wz, r.points) <= r.width * 0.5 + 1.5,
  );
};

const isPointInExclusionMask = (
  wx: number,
  wz: number,
  mask: NonNullable<WorldCompiledSettlement['village']>['exclusionMasks'][number],
  margin: number,
): boolean => {
  const rad = (mask.rotationDeg * Math.PI) / 180;
  const [c, s] = [Math.cos(rad), Math.sin(rad)];
  const dx = wx - mask.center[0];
  const dz = wz - mask.center[1];
  const lx = c * dx - s * dz;
  const lz = s * dx + c * dz;
  return Math.abs(lx) <= mask.halfSize[0] + margin && Math.abs(lz) <= mask.halfSize[1] + margin;
};

const hitsSettlementExclusion = (
  wx: number,
  wz: number,
  settlements: readonly WorldCompiledSettlement[],
): boolean =>
  settlements.some(
    (s) =>
      Math.hypot(wx - s.at[0], wz - s.at[1]) <= s.safeZone + 1.5 ||
      Boolean(s.village?.exclusionMasks.some((m) => isPointInExclusionMask(wx, wz, m, 1.0))),
  );

const hitsBuildingClearance = (
  wx: number,
  wz: number,
  crownRadius: number,
  settlements: readonly WorldCompiledSettlement[],
): boolean => {
  const minClear = crownRadius + 0.75;
  for (const s of settlements) {
    for (const p of s.placements) {
      if (distToPlacementBox(p, wx, wz) < minClear) return true;
    }
  }
  return false;
};

const isNearRoadOrBuilding = (
  wx: number,
  wz: number,
  crownRadius: number,
  roads: readonly WorldCompiledRoad[],
  settlements: readonly WorldCompiledSettlement[],
): boolean =>
  hitsBuildingClearance(wx, wz, crownRadius + 2.0, settlements) ||
  roads.some((r) => distToPolyline(wx, wz, r.points) <= r.width * 0.5 + crownRadius + 2.0);

const hitsCaveOpening = (
  wx: number,
  wz: number,
  crownRadius: number,
  caves: readonly WorldCompiledCave[],
  cavePortalMask: Uint8Array | undefined,
  hIdx: number,
): boolean => {
  if (cavePortalMask && (cavePortalMask[hIdx]! & 3) !== 0) return true;
  for (const c of caves) {
    for (const op of c.openings) {
      if (Math.hypot(wx - op.position[0], wz - op.position[2]) <= op.radius + crownRadius + 2.2) {
        return true;
      }
    }
  }
  return false;
};

/** Non-tree natural props fused into chunk voxels; catalog trees resolve via `TreeSpeciesMeta`. */
const NATURAL_PROP_ASSET_RE =
  /(?:fallen|dead|mossy)_log|rock|boulder|stone|outcrop|hedge|bush|shrub|thicket|berry/i;

const isBlockStampedScatterAsset = (asset: string): boolean =>
  isTreeAsset(asset) || NATURAL_PROP_ASSET_RE.test(asset);

/** Seeded biome palette draw for `wild_tree` rules: the placed species id, `null` for none. */
const resolvePlacedAsset = (
  ctx: ScatterCtx,
  sx: number,
  sz: number,
  biome: WorldBiomeId,
): string | null => {
  if (!ctx.palette) return ctx.rule.asset;
  const u = hash2d(Math.floor(sx), Math.floor(sz), ctx.source.terrain.seed + ctx.rule.seedOffset);
  return pickTreePaletteSpecies(biome, ctx.palette, u);
};

const isAvoided = (ctx: ScatterCtx, wx: number, wz: number, hIdx: number): boolean => {
  // Single-authority hard exclusion: r_crown + 0.75m building clearance + village exclusion + cave portals/skylights.
  const maxScale = ctx.blockStamped ? 1 : Math.max(1, ctx.rule.scaleRange[1]);
  const crownRadius = ctx.propRadius * maxScale;
  if (hitsCaveOpening(wx, wz, crownRadius, ctx.caves, ctx.cavePortalMask, hIdx)) return true;
  if (hitsBuildingClearance(wx, wz, crownRadius, ctx.settlements)) return true;
  if (isVillageOrBuildingLandUse(landUseAt(ctx.landUse, wx, wz))) return true;
  const { avoid } = ctx.rule;
  if (avoid.includes('settlements') && hitsSettlementExclusion(wx, wz, ctx.settlements)) {
    return true;
  }
  if (hitsAvoidedPath(wx, wz, avoid, ctx.roads)) return true;
  if (avoid.includes('water')) {
    const h = ctx.heights[hIdx]!;
    if (
      h <= ctx.source.terrain.seaLevel + 0.4 ||
      ctx.riverMask[hIdx]! > 0.1 ||
      ctx.waterLevel[hIdx]! >= h - 0.1
    ) {
      return true;
    }
  }
  return avoid.includes('cliffs') && ctx.normals[hIdx * 3 + 1]! < 0.78;
};

const matchesBiomeOrClimate = (
  rule: WorldScatterSpec,
  biome: WorldBiomeId,
  climateIdx: number,
): boolean => {
  const biomeOk = rule.biomes.includes('any') || rule.biomes.includes(biome);
  const climate = climateAt(climateIdx);
  return biomeOk && (rule.climates.length === 0 || rule.climates.includes(climate));
};

const bucketHitsTooClose = (
  bucket: readonly number[] | undefined,
  placed: readonly [number, number][],
  wx: number,
  wz: number,
  spacing: number,
): boolean => {
  if (!bucket) return false;
  for (const pIdx of bucket) {
    if (Math.hypot(wx - placed[pIdx]![0], wz - placed[pIdx]![1]) < spacing) return true;
  }
  return false;
};

const hasTooCloseNeighbor = (
  buckets: ReadonlyMap<string, number[]>,
  placed: readonly [number, number][],
  gr: number,
  gc: number,
  wx: number,
  wz: number,
  spacing: number,
  cell: number,
): boolean => {
  const rad = Math.max(1, Math.min(2, Math.ceil(spacing / cell)));
  for (let dr = -rad; dr <= rad; dr += 1) {
    for (let dc = -rad; dc <= rad; dc += 1) {
      if (bucketHitsTooClose(buckets.get(`${gr + dr}:${gc + dc}`), placed, wx, wz, spacing))
        return true;
    }
  }
  return false;
};

interface ScatterCtx {
  readonly rule: WorldScatterSpec;
  readonly propRadius: number;
  readonly blockStamped: boolean;
  /** Imported catalog species a `wild_tree` rule draws from; absent for every other asset. */
  readonly palette?: readonly TreeSpeciesId[];
  readonly source: WorldSourceUnit;
  readonly settlements: readonly WorldCompiledSettlement[];
  readonly roads: readonly WorldCompiledRoad[];
  readonly heights: Float32Array;
  readonly normals: Float32Array;
  readonly biomes: Uint8Array;
  readonly climates: Uint8Array;
  readonly riverMask: Float32Array;
  readonly waterLevel: Float32Array;
  readonly gridSize: number;
  readonly landUse: WorldLandUseMask;
  readonly caves: readonly WorldCompiledCave[];
  readonly cavePortalMask?: Uint8Array;
}

const sampleClusterDistance = (spacing: number, radius: number, rng: () => number): number =>
  spacing + rng() * (radius - spacing);

const expandClusterGrove = (
  ctx: ScatterCtx,
  seedInst: WorldScatterInstance,
  buckets: Map<string, number[]>,
  placed: [number, number][],
  cell: number,
  rng: () => number,
  remainingItems: number,
  remainingAttempts: number,
): {
  readonly members: WorldScatterInstance[];
  readonly attemptsUsed: number;
} => {
  const cluster = ctx.rule.cluster;
  if (
    !cluster ||
    cluster.spacing > cluster.radius ||
    remainingItems <= 0 ||
    remainingAttempts <= 0
  ) {
    return { members: [], attemptsUsed: 0 };
  }
  const half = ctx.source.terrain.size * 0.5 - 4;
  const members: WorldScatterInstance[] = [];
  const limit = Math.min(cluster.count - 1, remainingAttempts);
  let attemptsUsed = 0;
  for (let i = 0; i < limit && members.length < remainingItems; i += 1) {
    attemptsUsed += 1;
    const angle = rng() * Math.PI * 2;
    const dist = sampleClusterDistance(cluster.spacing, cluster.radius, rng);
    const wx = Math.max(-half, Math.min(half, seedInst.position[0] + Math.cos(angle) * dist));
    const wz = Math.max(-half, Math.min(half, seedInst.position[2] + Math.sin(angle) * dist));
    const sx = Math.floor(wx) + 0.5;
    const sz = Math.floor(wz) + 0.5;
    if (Math.hypot(sx - seedInst.position[0], sz - seedInst.position[2]) > cluster.radius) {
      continue;
    }
    const m = tryPlaceCandidate(ctx, wx, wz, buckets, placed, cell, rng, cluster.spacing);
    if (m) members.push(m);
  }
  return { members, attemptsUsed };
};

const resolveScatterScale = (
  ctx: ScatterCtx,
  sx: number,
  sz: number,
  rng: () => number,
): number => {
  const [sMin, sMax] = ctx.rule.scaleRange;
  const rawScale = sMin + rng() * (sMax - sMin);
  if (ctx.blockStamped) return 1;
  const crownRadius = ctx.propRadius * Math.max(1, sMax);
  return ctx.propRadius >= 3.0 &&
    isNearRoadOrBuilding(sx, sz, crownRadius, ctx.roads, ctx.settlements)
    ? Math.max(rawScale, 2.8 / 3.5)
    : rawScale;
};

const tryPlaceCandidate = (
  ctx: ScatterCtx,
  wx: number,
  wz: number,
  buckets: Map<string, number[]>,
  placed: [number, number][],
  cell: number,
  rng: () => number,
  spacingOverride?: number,
): WorldScatterInstance | null => {
  const { size } = ctx.source.terrain;
  const half = size * 0.5;
  const sx = Math.floor(wx) + 0.5;
  const sz = Math.floor(wz) + 0.5;
  const gc = Math.floor((sx + half) / cell);
  const gr = Math.floor((sz + half) / cell);
  const spacing = Math.max(1e-3, spacingOverride ?? ctx.rule.minSpacing);
  if (hasTooCloseNeighbor(buckets, placed, gr, gc, sx, sz, spacing, cell)) return null;
  const cellM = size / (ctx.gridSize - 1);
  const gx = Math.max(0, Math.min(ctx.gridSize - 1, Math.round((sx + half) / cellM)));
  const gz = Math.max(0, Math.min(ctx.gridSize - 1, Math.round((sz + half) / cellM)));
  const hIdx = gz * ctx.gridSize + gx;
  const biome = WORLD_BIOME_IDS[ctx.biomes[hIdx]!]!;
  if (!matchesBiomeOrClimate(ctx.rule, biome, ctx.climates[hIdx]!)) return null;
  const asset = resolvePlacedAsset(ctx, sx, sz, biome);
  if (asset === null || isAvoided(ctx, sx, sz, hIdx)) return null;
  const key = `${gr}:${gc}`;
  const bucket = buckets.get(key) ?? [];
  bucket.push(placed.length);
  buckets.set(key, bucket);
  placed.push([sx, sz]);
  const scale = resolveScatterScale(ctx, sx, sz, rng);
  const elevation =
    Math.round(
      sampleVoxelColumnElevation(
        ctx.heights,
        ctx.gridSize,
        size,
        ctx.source.terrain.chunkSize,
        sx,
        sz,
      ),
    ) || 0;
  return {
    scatterName: ctx.rule.name,
    asset,
    position: [sx, elevation, sz],
    rotationY: (Math.floor(rng() * 4) & 3) * (Math.PI * 0.5),
    scale,
    biome,
  };
};

const scatterSingleRule = (ctx: ScatterCtx): WorldScatterInstance[] => {
  if (ctx.rule.density <= 0) return [];
  const { size, seed } = ctx.source.terrain;
  const rng = createMulberry32(seed + ctx.rule.seedOffset * 4099, true);
  const cell = Math.max(
    1e-6,
    Math.max(ctx.rule.minSpacing, ctx.rule.cluster?.spacing ?? 0) / Math.SQRT2,
  );
  const buckets = new Map<string, number[]>();
  const placed: [number, number][] = [];
  const results: WorldScatterInstance[] = [];
  const targetCount = Math.max(1, Math.round((size * size * ctx.rule.density) / 140));
  const maxAttempts = Math.min(8000, Math.max(12, targetCount * 6));
  for (let attempt = 0; attempt < maxAttempts && results.length < targetCount; attempt += 1) {
    const inst = tryPlaceCandidate(
      ctx,
      (rng() - 0.5) * (size - 8),
      (rng() - 0.5) * (size - 8),
      buckets,
      placed,
      cell,
      rng,
    );
    if (!inst) continue;
    results.push(inst);
    if (ctx.rule.cluster) {
      const expanded = expandClusterGrove(
        ctx,
        inst,
        buckets,
        placed,
        cell,
        rng,
        targetCount - results.length,
        maxAttempts - attempt - 1,
      );
      results.push(...expanded.members);
      attempt += expanded.attemptsUsed;
    }
  }
  return results;
};

/** Generates deterministic, avoidance-aware Poisson-disk scatter instances across biomes. */
export const generateWorldScatter = (
  source: WorldSourceUnit,
  settlements: readonly WorldCompiledSettlement[],
  roads: readonly WorldCompiledRoad[],
  heights: Float32Array,
  normals: Float32Array,
  biomes: Uint8Array,
  climates: Uint8Array,
  riverMask: Float32Array,
  waterLevel: Float32Array,
  gridSize: number,
  landUse: WorldLandUseMask,
  caves: readonly WorldCompiledCave[] = [],
  cavePortalMask?: Uint8Array,
  treeSpecies: readonly TreeSpeciesId[] = [],
): readonly WorldScatterInstance[] =>
  source.scatters.flatMap((rule) =>
    scatterSingleRule({
      rule,
      propRadius: scatterPropRadius(rule.asset),
      blockStamped: isBlockStampedScatterAsset(rule.asset),
      ...(classifyTreeAsset(rule.asset).kind === 'palette' ? { palette: treeSpecies } : {}),
      source,
      settlements,
      roads,
      heights,
      normals,
      biomes,
      climates,
      riverMask,
      waterLevel,
      gridSize,
      landUse,
      caves,
      ...(cavePortalMask ? { cavePortalMask } : {}),
    }),
  );

import { hash2d } from '../../math/noise';
import { sampleLanePoints } from './village/modernLane';
import { type FixtureCatalog } from './village/propCatalog';
import { createMulberry32 } from '../../math/rng';
import type { WorldScatterSpec, WorldSourceUnit } from '../../project/world/contract';

import {
  type WorldBiomeId,
  type WorldCompiledCave,
  type WorldCompiledPoi,
  type WorldCompiledRoad,
  type WorldCompiledSettlement,
  type WorldLandUseMask,
  type WorldScatterInstance,
} from './contract';
import { hitsSettlementFootprint, isVillageOrBuildingLandUse } from './landUse';
import { fullLandUse, type LandUseView } from './landUseView';
import {
  createScatterPolicies,
  type ScatterEnvironment,
  type ScatterPolicy,
} from './scatterPolicy';
import { resolveScatterDemand, SCATTER_AREA_UNIT_M2 } from './scatterDensity';

import { worldLod0ColumnGrid } from './columnGrid';
import { PlacementResolver } from './placement';
import { groundGeometry, reserveScatter } from './placementFacts';
import { radiusBounds, WorldSpatialBins } from './spatialBins';
import { classifyTreeAsset, pickTreePaletteSpecies, type TreeSpeciesId } from './treeCatalog';
import {
  createStreetTreeObstacleIndex,
  scatterStreetObstacle,
  type StreetTreeObstacleIndex,
} from './village/streetTreeObstacles';
import { worldGridIndex } from './walkability';

const EDGE_MARGIN_M = 4;
const MAX_ATTEMPTS_CAP = 8000;

interface ScatterDensityReport {
  readonly scatterName: string;
  readonly asset: string;
  readonly eligibleAreaM2: number;
  readonly requestedDensity: number;
  readonly achievedDensity: number;
  readonly requestedCount: number;
  readonly feasibleCount: number;
  readonly placedCount: number;
  readonly achievedCount: number;
  readonly rejections: Readonly<Record<string, number>>;
  readonly collisionChecks: number;
}

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const bumpReason = (reasons: Map<string, number>, reason: string): void => {
  reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
};

const sortedReasons = (reasons: ReadonlyMap<string, number>): Readonly<Record<string, number>> =>
  Object.fromEntries([...reasons].sort(([a], [b]) => compareText(a, b)));

/** Seeded biome palette draw for `wild_tree` rules: the placed species id, `null` for none. */
const resolvePlacedAsset = (
  ctx: ScatterCtx,
  sx: number,
  sz: number,
  biome: WorldBiomeId,
): string | null => {
  if (!ctx.palette) return ctx.rule.asset;
  const u = hash2d(Math.floor(sx), Math.floor(sz), ctx.source.terrain.seed + ctx.rule.seedOffset);
  return pickTreePaletteSpecies(
    ctx.growth,
    biome,
    ctx.palette,
    u,
    hitsSettlementFootprint(sx, sz, 0, ctx.settlements),
  );
};

const matchesBiomeOrClimate = (
  rule: WorldScatterSpec,
  biome: WorldBiomeId,
  climate: string,
): boolean => {
  const biomeOk = rule.biomes.includes('any') || rule.biomes.includes(biome);
  return biomeOk && (rule.climates.length === 0 || rule.climates.includes(climate));
};

interface ScatterMetrics {
  readonly rejections: Map<string, number>;
  collisionChecks: number;
}

const hasTooCloseNeighbor = (
  bins: WorldSpatialBins<readonly [number, number]>,
  wx: number,
  wz: number,
  spacing: number,
  metrics: ScatterMetrics,
): boolean =>
  spacing > 0 &&
  bins.someBounds(radiusBounds(wx, wz, spacing), ([px, pz]) => {
    metrics.collisionChecks += 1;
    return Math.hypot(wx - px, wz - pz) < spacing;
  });

interface ScatterCtx extends ScatterEnvironment {
  readonly resolver: PlacementResolver;
  readonly fixtures: FixtureCatalog;
  readonly rule: WorldScatterSpec;
  readonly policy: ScatterPolicy;
  readonly retries: { remaining: number };
  /** Imported catalog species a `wild_tree` rule draws from; absent for every other asset. */
  readonly palette?: readonly TreeSpeciesId[];
  readonly streetObstacles: StreetTreeObstacleIndex;
  readonly source: WorldSourceUnit;
  readonly profiles: import('./biomeProfiles').TerrainProfiles;
  readonly biomes: Uint8Array;
  readonly climates: Uint8Array;
}

interface ChunkCell {
  readonly cx: number;
  readonly cz: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
  readonly eligibleCells: number;
}

const isCellBaseEligible = (
  ctx: ScatterCtx,
  landUse: LandUseView,
  wx: number,
  wz: number,
  idx: number,
): boolean => {
  const hf = ctx.heightfield;
  const biome = ctx.profiles.biomes[ctx.biomes[idx]!]!.id;
  const climate = ctx.profiles.labels[ctx.climates[idx]!]!;
  if (!matchesBiomeOrClimate(ctx.rule, biome, climate)) return false;
  if ((hf.cavePortalMask[idx]! & 3) !== 0) return false;
  if (isVillageOrBuildingLandUse(landUse.sample(wx, wz))) return false;
  if (ctx.rule.avoid.includes('cliffs') && hf.normals[idx * 3 + 1]! < 0.78) return false;
  if (!ctx.rule.avoid.includes('water')) return true;
  const h = hf.heights[idx]!;
  return !(h <= hf.seaLevel + 0.4 || hf.riverMask[idx]! > 0.1 || hf.waterLevel[idx]! >= h - 0.1);
};

const measureEligibleChunks = (
  ctx: ScatterCtx,
): { readonly eligibleAreaM2: number; readonly chunks: readonly ChunkCell[] } => {
  const hf = ctx.heightfield;
  const landUse = fullLandUse(ctx.landUse);
  const half = hf.size * 0.5;
  const chunkSpan = Math.max(8, hf.chunkSize);
  const chunksPerAxis = Math.max(1, Math.ceil(hf.size / chunkSpan));
  const counts = new Uint32Array(chunksPerAxis * chunksPerAxis);
  let totalCells = 0;
  for (let gz = 0; gz < hf.gridSize; gz += 1) {
    const wz = gz * hf.cellSize - half;
    if (Math.abs(wz) > half - EDGE_MARGIN_M) continue;
    const cz = Math.min(chunksPerAxis - 1, Math.max(0, Math.floor((wz + half) / chunkSpan)));
    for (let gx = 0; gx < hf.gridSize; gx += 1) {
      const wx = gx * hf.cellSize - half;
      if (Math.abs(wx) > half - EDGE_MARGIN_M) continue;
      if (!isCellBaseEligible(ctx, landUse, wx, wz, gz * hf.gridSize + gx)) continue;
      const cx = Math.min(chunksPerAxis - 1, Math.max(0, Math.floor((wx + half) / chunkSpan)));
      counts[cz * chunksPerAxis + cx]! += 1;
      totalCells += 1;
    }
  }
  const chunks: ChunkCell[] = [];
  for (let cz = 0; cz < chunksPerAxis; cz += 1) {
    for (let cx = 0; cx < chunksPerAxis; cx += 1) {
      const eligibleCells = counts[cz * chunksPerAxis + cx]!;
      if (eligibleCells === 0) continue;
      chunks.push({
        cx,
        cz,
        minX: Math.max(-half + EDGE_MARGIN_M, -half + cx * chunkSpan),
        maxX: Math.min(half - EDGE_MARGIN_M, -half + (cx + 1) * chunkSpan),
        minZ: Math.max(-half + EDGE_MARGIN_M, -half + cz * chunkSpan),
        maxZ: Math.min(half - EDGE_MARGIN_M, -half + (cz + 1) * chunkSpan),
        eligibleCells,
      });
    }
  }
  return { eligibleAreaM2: totalCells * hf.cellSize * hf.cellSize, chunks };
};

interface RawPoseCandidate {
  readonly id: string;
  readonly priority: number;
  readonly wx: number;
  readonly wz: number;
  readonly scale: number;
  readonly rotationY: number;
}

const buildChunkCandidates = (
  ctx: ScatterCtx,
  chunks: readonly ChunkCell[],
  targetCount: number,
): RawPoseCandidate[] => {
  const totalEligible = chunks.reduce((sum, c) => sum + c.eligibleCells, 0);
  if (totalEligible === 0 || targetCount <= 0) return [];
  const totalBudget = Math.min(MAX_ATTEMPTS_CAP, Math.max(12, targetCount * 24));
  const seedBase = ctx.source.terrain.seed + ctx.rule.seedOffset * 4099;
  const [minScale, maxScale] = ctx.rule.scaleRange;
  const out: RawPoseCandidate[] = [];
  for (const chunk of chunks) {
    const share = Math.max(1, Math.round((totalBudget * chunk.eligibleCells) / totalEligible));
    for (let slot = 0; slot < share; slot += 1) {
      const u = hash2d(chunk.cx * 97 + slot, chunk.cz * 131 + slot, seedBase + 11);
      const v = hash2d(chunk.cx * 157 + slot, chunk.cz * 211 + slot, seedBase + 29);
      const s = hash2d(chunk.cx * 239 + slot, chunk.cz * 271 + slot, seedBase + 53);
      const r = hash2d(chunk.cx * 307 + slot, chunk.cz * 349 + slot, seedBase + 71);
      const p = hash2d(chunk.cx * 389 + slot, chunk.cz * 419 + slot, seedBase + 97);
      const scale = ctx.policy.blockStamped ? 1 : minScale + s * (maxScale - minScale);
      out.push({
        id: `${ctx.rule.name}:${chunk.cx}:${chunk.cz}:${slot}`,
        priority: p,
        wx: chunk.minX + u * (chunk.maxX - chunk.minX),
        wz: chunk.minZ + v * (chunk.maxZ - chunk.minZ),
        scale,
        rotationY: (Math.floor(r * 4) & 3) * (Math.PI * 0.5),
      });
    }
  }
  out.sort((a, b) => a.priority - b.priority || compareText(a.id, b.id));
  return out;
};

const sampleClusterDistance = (spacing: number, radius: number, rng: () => number): number =>
  spacing + rng() * (radius - spacing);

function* nearbyCells(step: number, spacing: number) {
  const limit = Math.max(1, Math.min(4, Math.ceil(spacing / step)));
  for (let radius = 1; radius <= limit; radius++) {
    for (let i = -radius; i < radius; i++) {
      yield [i * step, -radius * step] as const;
      yield [radius * step, i * step] as const;
      yield [-i * step, radius * step] as const;
      yield [-radius * step, -i * step] as const;
    }
  }
}

const expandClusterGrove = (
  ctx: ScatterCtx,
  seedInst: WorldScatterInstance,
  bins: WorldSpatialBins<readonly [number, number]>,
  metrics: ScatterMetrics,
  remainingItems: number,
  remainingAttempts: number,
  rng: () => number,
): readonly WorldScatterInstance[] => {
  const cluster = ctx.rule.cluster;
  if (!cluster || cluster.spacing > cluster.radius || remainingItems <= 0 || remainingAttempts <= 0)
    return [];
  const ring =
    cluster.spacing === cluster.radius ? ctx.resolver.ringOffsets(cluster.radius) : undefined;
  const start = ring ? Math.floor(rng() * ring.length) : 0;
  const half = ctx.source.terrain.size * 0.5 - EDGE_MARGIN_M;
  const [minScale, maxScale] = ctx.rule.scaleRange;
  const members: WorldScatterInstance[] = [];
  const target = Math.min(cluster.count - 1, remainingItems);
  const limit = Math.min(ring?.length ?? target * 4, remainingAttempts);
  for (let i = 0; i < limit && members.length < target; i += 1) {
    const angle = rng() * Math.PI * 2;
    const dist = sampleClusterDistance(cluster.spacing, cluster.radius, rng);
    const [dx, dz] = ring?.[(i + start) % ring.length] ?? [
      Math.cos(angle) * dist,
      Math.sin(angle) * dist,
    ];
    const scale = ctx.policy.blockStamped ? 1 : minScale + rng() * (maxScale - minScale);
    const rotationY = (Math.floor(rng() * 4) & 3) * (Math.PI * 0.5);
    const wx = Math.max(-half, Math.min(half, seedInst.position[0] + dx));
    const wz = Math.max(-half, Math.min(half, seedInst.position[2] + dz));
    const m = tryPlaceCandidate(ctx, wx, wz, scale, rotationY, bins, metrics, seedInst, false);
    if (m) members.push(m);
  }
  return members;
};

const tryPlaceCandidate = (
  ctx: ScatterCtx,
  wx: number,
  wz: number,
  scale: number,
  rotationY: number,
  bins: WorldSpatialBins<readonly [number, number]>,
  metrics: ScatterMetrics,
  parent?: WorldScatterInstance,
  retry = true,
): WorldScatterInstance | null => {
  const geometry = groundGeometry(ctx.fixtures, ctx.rule.asset, scale);
  const box = ctx.resolver.ground([wx, wz], (rotationY * 180) / Math.PI, geometry);
  const [sx, , sz] = box.position;
  if (
    parent &&
    Math.hypot(sx - parent.position[0], sz - parent.position[2]) > ctx.rule.cluster!.radius
  ) {
    bumpReason(metrics.rejections, 'spacing');
    return null;
  }
  const spacing = Math.max(1e-3, parent ? ctx.rule.cluster!.spacing : ctx.rule.minSpacing);
  if (hasTooCloseNeighbor(bins, sx, sz, spacing, metrics)) {
    bumpReason(metrics.rejections, 'spacing');
    return null;
  }
  const hIdx = worldGridIndex(ctx.heightfield, sx, sz);
  const biome = ctx.profiles.biomes[ctx.biomes[hIdx]!]!.id;
  const climate = ctx.profiles.labels[ctx.climates[hIdx]!]!;
  if (!matchesBiomeOrClimate(ctx.rule, biome, climate)) {
    bumpReason(
      metrics.rejections,
      ctx.rule.biomes.includes('any') || ctx.rule.biomes.includes(biome) ? 'climate' : 'biome',
    );
    return null;
  }
  const asset = resolvePlacedAsset(ctx, sx, sz, biome);
  if (asset === null) {
    bumpReason(metrics.rejections, 'empty_asset');
    return null;
  }
  const excluded = ctx.policy.exclusionAt(sx, sz, asset);
  if (excluded !== null) {
    bumpReason(metrics.rejections, excluded);
    return null;
  }
  metrics.collisionChecks += 1;
  if (ctx.streetObstacles.hits({ asset, position: [sx, 0, sz], scale: ctx.policy.maxScale })) {
    bumpReason(metrics.rejections, 'street crown clearance');
    return null;
  }
  const inst: WorldScatterInstance = {
    scatterName: ctx.rule.name,
    asset,
    position: box.position,
    rotationY,
    scale,
    biome,
  };
  if (reserveScatter(ctx.resolver, ctx.fixtures, inst)) {
    if (!retry || parent || !ctx.policy.blockStamped) {
      bumpReason(metrics.rejections, 'support');
      return null;
    }
    const { step } = worldLod0ColumnGrid(ctx.heightfield);
    for (const [dx, dz] of nearbyCells(step, ctx.rule.minSpacing)) {
      if (ctx.retries.remaining-- <= 0) break;
      const next = tryPlaceCandidate(
        ctx,
        sx + dx,
        sz + dz,
        scale,
        rotationY,
        bins,
        metrics,
        undefined,
        false,
      );
      if (next) return next;
    }
    bumpReason(metrics.rejections, 'support');
    return null;
  }
  bins.addPoint(sx, sz, [sx, sz]);
  ctx.streetObstacles.add(scatterStreetObstacle(inst));
  return inst;
};

const scatterRoadRule = (
  ctx: ScatterCtx,
  bins: WorldSpatialBins<readonly [number, number]>,
  metrics: ScatterMetrics,
): { readonly instances: WorldScatterInstance[]; readonly eligibleAreaM2: number } => {
  const results: WorldScatterInstance[] = [];
  const radius =
    Math.hypot(...(ctx.fixtures[ctx.rule.asset]?.half ?? [0, 0])) * ctx.policy.maxScale;
  const bound = ctx.source.terrain.size / 2 - radius;
  const rng = createMulberry32(ctx.source.terrain.seed + ctx.rule.seedOffset * 4099, true);
  const [minScale, maxScale] = ctx.rule.scaleRange;
  let eligibleAreaM2 = 0;
  let budget = MAX_ATTEMPTS_CAP;
  for (const road of [...ctx.roads]
    .filter((r) => r.kind === 'road')
    .sort((a, b) => compareText(a.name, b.name))) {
    const offset = road.width / 2 + 2 + radius;
    for (const { at, dir } of sampleLanePoints(road, ctx.rule.minSpacing)) {
      if (!budget--) return { instances: results, eligibleAreaM2 };
      const x = at[0] - dir[1] * offset;
      const z = at[1] + dir[0] * offset;
      if (Math.max(Math.abs(x), Math.abs(z)) > bound) continue;
      eligibleAreaM2 += ctx.rule.minSpacing * Math.max(1, radius * 2);
      const scale = ctx.policy.blockStamped ? 1 : minScale + rng() * (maxScale - minScale);
      const rotationY = (Math.floor(rng() * 4) & 3) * (Math.PI * 0.5);
      const inst = tryPlaceCandidate(ctx, x, z, scale, rotationY, bins, metrics, undefined, false);
      if (inst) results.push(inst);
    }
  }
  return { instances: results, eligibleAreaM2 };
};

const makeReport = (
  rule: WorldScatterSpec,
  eligibleAreaM2: number,
  requestedCount: number,
  feasibleCount: number,
  placedCount: number,
  metrics: ScatterMetrics,
): ScatterDensityReport => ({
  scatterName: rule.name,
  asset: rule.asset,
  eligibleAreaM2,
  requestedDensity: rule.density,
  achievedDensity: eligibleAreaM2 > 0 ? (placedCount * SCATTER_AREA_UNIT_M2) / eligibleAreaM2 : 0,
  requestedCount,
  feasibleCount,
  placedCount,
  achievedCount: placedCount,
  rejections: sortedReasons(metrics.rejections),
  collisionChecks: metrics.collisionChecks,
});

const footprintRadiusOf = (ctx: ScatterCtx): number => {
  const half = ctx.fixtures[ctx.rule.asset]?.half;
  if (!half) return 0;
  return Math.hypot(half[0], half[1]) * ctx.policy.maxScale;
};

const scatterSingleRule = (
  ctx: ScatterCtx,
): { readonly instances: WorldScatterInstance[]; readonly report: ScatterDensityReport } => {
  const metrics: ScatterMetrics = { rejections: new Map(), collisionChecks: 0 };
  if (ctx.rule.density <= 0) {
    return { instances: [], report: makeReport(ctx.rule, 0, 0, 0, 0, metrics) };
  }
  const spacingSpan = Math.max(1, ctx.rule.minSpacing, ctx.rule.cluster?.spacing ?? 0);
  const bins = new WorldSpatialBins<readonly [number, number]>(spacingSpan);
  if (ctx.rule.along) {
    const roadOut = scatterRoadRule(ctx, bins, metrics);
    const demand = resolveScatterDemand({
      eligibleAreaM2: roadOut.eligibleAreaM2,
      requestedDensity: ctx.rule.density,
      minSpacingM: ctx.rule.minSpacing,
      footprintRadiusM: footprintRadiusOf(ctx),
      availablePlacements: roadOut.instances.length,
      hardCap: MAX_ATTEMPTS_CAP,
    });
    return {
      instances: roadOut.instances,
      report: makeReport(
        ctx.rule,
        roadOut.eligibleAreaM2,
        demand.requestedCount,
        demand.feasibleCount,
        roadOut.instances.length,
        metrics,
      ),
    };
  }
  const { eligibleAreaM2, chunks } = measureEligibleChunks(ctx);
  const eligibleCells = chunks.reduce((sum, c) => sum + c.eligibleCells, 0);
  const demand = resolveScatterDemand({
    eligibleAreaM2,
    requestedDensity: ctx.rule.density,
    minSpacingM: ctx.rule.minSpacing,
    footprintRadiusM: footprintRadiusOf(ctx),
    availablePlacements: eligibleCells,
    hardCap: MAX_ATTEMPTS_CAP,
  });
  const targetCount = demand.feasibleCount;
  if (targetCount <= 0 || chunks.length === 0) {
    return {
      instances: [],
      report: makeReport(ctx.rule, eligibleAreaM2, demand.requestedCount, 0, 0, metrics),
    };
  }
  const candidates = buildChunkCandidates(ctx, chunks, targetCount);
  const rng = createMulberry32(ctx.source.terrain.seed + ctx.rule.seedOffset * 4099, true);
  const results: WorldScatterInstance[] = [];
  for (let i = 0; i < candidates.length && results.length < targetCount; i += 1) {
    const c = candidates[i]!;
    const inst = tryPlaceCandidate(ctx, c.wx, c.wz, c.scale, c.rotationY, bins, metrics);
    if (!inst) continue;
    results.push(inst);
    if (ctx.rule.cluster) {
      results.push(
        ...expandClusterGrove(
          ctx,
          inst,
          bins,
          metrics,
          targetCount - results.length,
          candidates.length - i - 1,
          rng,
        ),
      );
    }
  }
  results.sort(
    (a, b) =>
      a.position[0] - b.position[0] ||
      a.position[2] - b.position[2] ||
      compareText(a.asset, b.asset),
  );
  return {
    instances: results,
    report: makeReport(
      ctx.rule,
      eligibleAreaM2,
      demand.requestedCount,
      demand.feasibleCount,
      results.length,
      metrics,
    ),
  };
};

/** Generates deterministic, area-weighted scatter instances together with density telemetry. */
const planWorldScatter = (
  profiles: import('./biomeProfiles').TerrainProfiles,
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
  caves: readonly WorldCompiledCave[],
  cavePortalMask: Uint8Array,
  treeSpecies: readonly TreeSpeciesId[],
  growth: import('./growth').Growth,
  pois: readonly Pick<WorldCompiledPoi, 'asset' | 'position' | 'facingDeg' | 'scale'>[],
  fixtures: FixtureCatalog,
  shared?: PlacementResolver,
): {
  readonly instances: readonly WorldScatterInstance[];
  readonly reports: readonly ScatterDensityReport[];
} => {
  const env: ScatterEnvironment = {
    treeSpecies,
    growth,
    settlements,
    roads,
    landUse,
    caves,
    pois,
    fixtures,
    heightfield: {
      size: source.terrain.size,
      chunkSize: source.terrain.chunkSize,
      gridSize,
      cellSize: source.terrain.size / (gridSize - 1),
      seaLevel: source.terrain.seaLevel,
      heights,
      normals,
      riverMask,
      waterLevel,
      cavePortalMask,
    },
  };
  const resolver = shared ?? new PlacementResolver(env.heightfield);
  const policyFor = createScatterPolicies(env);
  const streetObstacles = createStreetTreeObstacleIndex(fixtures, growth);
  const sortedRules = [...source.scatters].sort(
    (a, b) => compareText(a.name, b.name) || a.seedOffset - b.seedOffset,
  );
  const instances: WorldScatterInstance[] = [];
  const reports: ScatterDensityReport[] = [];
  for (const rule of sortedRules) {
    const out = scatterSingleRule({
      ...env,
      resolver,
      fixtures,
      rule,
      policy: policyFor(rule),
      retries: { remaining: MAX_ATTEMPTS_CAP },
      ...(classifyTreeAsset(growth, rule.asset).kind === 'palette' ? { palette: treeSpecies } : {}),
      streetObstacles,
      source,
      profiles,
      biomes,
      climates,
    });
    instances.push(...out.instances);
    reports.push(out.report);
  }
  return { instances, reports };
};

/** Generates deterministic, avoidance-aware scatter instances across biomes. */
export const generateWorldScatter = (
  profiles: import('./biomeProfiles').TerrainProfiles,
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
  caves: readonly WorldCompiledCave[],
  cavePortalMask: Uint8Array,
  treeSpecies: readonly TreeSpeciesId[],
  growth: import('./growth').Growth,
  pois: readonly Pick<WorldCompiledPoi, 'asset' | 'position' | 'facingDeg' | 'scale'>[],
  fixtures: FixtureCatalog,
  shared?: PlacementResolver,
): readonly WorldScatterInstance[] =>
  planWorldScatter(
    profiles,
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
    cavePortalMask,
    treeSpecies,
    growth,
    pois,
    fixtures,
    shared,
  ).instances;

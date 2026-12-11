import { createMulberry32 } from '../../math/rng';
import type { WorldScatterSpec, WorldSourceUnit } from '../../project/world/contract';
import { climateAt } from './biome';
import {
  WORLD_BIOME_IDS,
  type WorldBiomeId,
  type WorldCompiledCave,
  type WorldCompiledPoi,
  type WorldCompiledRoad,
  type WorldCompiledSettlement,
  type WorldLandUseMask,
  type WorldScatterInstance,
} from './contract';
import { hitsSettlementFootprint } from './landUse';
import { hash2d, sampleVoxelColumnElevation } from './noise';
import {
  createScatterPolicies,
  isNearRoadOrBuilding,
  type ScatterEnvironment,
  type ScatterPolicy,
} from './scatterPolicy';
import {
  classifyTreeAsset,
  pickTreePaletteSpecies,
  resolveTreeAsset,
  type TreeSpeciesId,
} from './treeCatalog';
import { isWorldPropAsset } from './village/propCatalog';
import {
  isStreetTreeAsset,
  streetTreeObstacleViolation,
  type StreetTreeObstacle,
} from './village/streetTreeSite';
import { worldGridIndex } from './walkability';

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
    biome,
    ctx.palette,
    u,
    hitsSettlementFootprint(sx, sz, 0, ctx.settlements),
  );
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
      const bucket = buckets.get(`${gr + dr}:${gc + dc}`);
      if (bucket?.some((i) => Math.hypot(wx - placed[i]![0], wz - placed[i]![1]) < spacing)) {
        return true;
      }
    }
  }
  return false;
};

interface ScatterCtx extends ScatterEnvironment {
  readonly rule: WorldScatterSpec;
  readonly policy: ScatterPolicy;
  /** Imported catalog species a `wild_tree` rule draws from; absent for every other asset. */
  readonly palette?: readonly TreeSpeciesId[];
  readonly placedStreetTrees: (readonly [number, number])[];
  readonly placedStreetObstacles: StreetTreeObstacle[];
  readonly source: WorldSourceUnit;
  readonly biomes: Uint8Array;
  readonly climates: Uint8Array;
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
  if (ctx.policy.blockStamped) return 1;
  return ctx.policy.propRadius >= 3.0 &&
    isNearRoadOrBuilding(sx, sz, ctx.policy.crownRadius, ctx.roads, ctx.settlements)
    ? Math.max(rawScale, 2.8 / 3.5)
    : rawScale;
};

const hitsPlacedStreetObstacle = (
  ctx: ScatterCtx,
  sx: number,
  sz: number,
  asset: string,
): boolean => {
  if (isStreetTreeAsset(asset)) {
    return ctx.placedStreetObstacles.some(
      (obs) => streetTreeObstacleViolation([sx, sz], obs) !== null,
    );
  }
  if (resolveTreeAsset(asset) === null && !isWorldPropAsset(asset)) return false;
  const maxScale = ctx.policy.blockStamped ? 1 : Math.max(1, ctx.rule.scaleRange[1]);
  const candidate: StreetTreeObstacle = { asset, position: [sx, 0, sz], scale: maxScale };
  return ctx.placedStreetTrees.some((at) => streetTreeObstacleViolation(at, candidate) !== null);
};

const recordPlacedStreetObstacle = (ctx: ScatterCtx, inst: WorldScatterInstance): void => {
  if (isStreetTreeAsset(inst.asset)) {
    ctx.placedStreetTrees.push([inst.position[0], inst.position[2]]);
  }
  if (resolveTreeAsset(inst.asset) !== null || isWorldPropAsset(inst.asset)) {
    ctx.placedStreetObstacles.push({
      asset: inst.asset,
      position: inst.position,
      facingDeg: (inst.rotationY * 180) / Math.PI,
      scale: inst.scale,
    });
  }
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
  const hIdx = worldGridIndex(ctx.heightfield, sx, sz);
  const biome = WORLD_BIOME_IDS[ctx.biomes[hIdx]!]!;
  if (!matchesBiomeOrClimate(ctx.rule, biome, ctx.climates[hIdx]!)) return null;
  const asset = resolvePlacedAsset(ctx, sx, sz, biome);
  if (asset === null || ctx.policy.exclusionAt(sx, sz, asset) !== null) return null;
  if (hitsPlacedStreetObstacle(ctx, sx, sz, asset)) return null;
  const key = `${gr}:${gc}`;
  const bucket = buckets.get(key) ?? [];
  bucket.push(placed.length);
  buckets.set(key, bucket);
  placed.push([sx, sz]);
  const scale = resolveScatterScale(ctx, sx, sz, rng);
  const elevation =
    Math.round(
      sampleVoxelColumnElevation(
        ctx.heightfield.heights,
        ctx.heightfield.gridSize,
        size,
        ctx.source.terrain.chunkSize,
        sx,
        sz,
      ),
    ) || 0;
  const inst: WorldScatterInstance = {
    scatterName: ctx.rule.name,
    asset,
    position: [sx, elevation, sz],
    rotationY: (Math.floor(rng() * 4) & 3) * (Math.PI * 0.5),
    scale,
    biome,
  };
  recordPlacedStreetObstacle(ctx, inst);
  return inst;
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
  caves: readonly WorldCompiledCave[],
  cavePortalMask: Uint8Array,
  treeSpecies: readonly TreeSpeciesId[] = [],
  pois: readonly Pick<WorldCompiledPoi, 'asset' | 'position' | 'facingDeg' | 'scale'>[] = [],
): readonly WorldScatterInstance[] => {
  const env: ScatterEnvironment = {
    settlements,
    roads,
    landUse,
    caves,
    pois,
    heightfield: {
      size: source.terrain.size,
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
  const policyFor = createScatterPolicies(env);
  const placedStreetTrees: (readonly [number, number])[] = [];
  const placedStreetObstacles: StreetTreeObstacle[] = [];
  return source.scatters.flatMap((rule) =>
    scatterSingleRule({
      ...env,
      rule,
      policy: policyFor(rule),
      ...(classifyTreeAsset(rule.asset).kind === 'palette' ? { palette: treeSpecies } : {}),
      placedStreetTrees,
      placedStreetObstacles,
      source,
      biomes,
      climates,
    }),
  );
};

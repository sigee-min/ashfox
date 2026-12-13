import { STANDARD_FIXTURES, type FixtureCatalog } from './village/propCatalog';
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
import { hash2d } from './noise';
import {
  createScatterPolicies,
  type ScatterEnvironment,
  type ScatterPolicy,
} from './scatterPolicy';

import { worldLod0ColumnGrid } from './columnGrid';
import { PlacementResolver } from './placement';
import { groundGeometry } from './placementFacts';
import { classifyTreeAsset, pickTreePaletteSpecies, type TreeSpeciesId } from './treeCatalog';
import {
  createStreetTreeObstacleIndex,
  scatterStreetObstacle,
  type StreetTreeObstacleIndex,
} from './village/streetTreeObstacles';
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
  readonly resolver: PlacementResolver;
  readonly fixtures: FixtureCatalog;
  readonly rule: WorldScatterSpec;
  readonly policy: ScatterPolicy;
  readonly retries: { remaining: number };
  /** Imported catalog species a `wild_tree` rule draws from; absent for every other asset. */
  readonly palette?: readonly TreeSpeciesId[];
  readonly streetObstacles: StreetTreeObstacleIndex;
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
  const ring =
    cluster.spacing === cluster.radius ? ctx.resolver.ringOffsets(cluster.radius) : undefined;
  const start = ring ? Math.floor(rng() * ring.length) : 0;
  const half = ctx.source.terrain.size * 0.5 - 4;
  const members: WorldScatterInstance[] = [];
  const target = Math.min(cluster.count - 1, remainingItems);
  const limit = Math.min(ring?.length ?? target * 4, remainingAttempts);
  let attemptsUsed = 0;
  for (let i = 0; i < limit && members.length < target; i += 1) {
    attemptsUsed += 1;
    const angle = rng() * Math.PI * 2;
    const dist = sampleClusterDistance(cluster.spacing, cluster.radius, rng);
    const [dx, dz] = ring?.[(i + start) % ring.length] ?? [
      Math.cos(angle) * dist,
      Math.sin(angle) * dist,
    ];
    const wx = Math.max(-half, Math.min(half, seedInst.position[0] + dx));
    const wz = Math.max(-half, Math.min(half, seedInst.position[2] + dz));
    const m = tryPlaceCandidate(ctx, wx, wz, buckets, placed, cell, rng, seedInst);
    if (m) members.push(m);
  }
  return { members, attemptsUsed };
};

const resolveScatterScale = (ctx: ScatterCtx, rng: () => number): number => {
  const [min, max] = ctx.rule.scaleRange;
  // Consume the same draw for stamps so rotations and later candidates stay seed-stable.
  const scale = min + rng() * (max - min);
  return ctx.policy.blockStamped ? 1 : scale;
};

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

const retryNearby = (
  ctx: ScatterCtx,
  x: number,
  z: number,
  tryAt: (x: number, z: number) => WorldScatterInstance | null,
) => {
  const { step } = worldLod0ColumnGrid({
    ...ctx.heightfield,
    chunkSize: ctx.source.terrain.chunkSize,
  });
  for (const [dx, dz] of nearbyCells(step, ctx.rule.minSpacing)) {
    if (ctx.retries.remaining-- <= 0) break;
    const next = tryAt(x + dx, z + dz);
    if (next) return next;
  }
  return null;
};

const tryPlaceCandidate = (
  ctx: ScatterCtx,
  wx: number,
  wz: number,
  buckets: Map<string, number[]>,
  placed: [number, number][],
  cell: number,
  rng: () => number,
  parent?: WorldScatterInstance,
  retry = true,
): WorldScatterInstance | null => {
  const { size } = ctx.source.terrain;
  const half = size * 0.5;
  const scale = resolveScatterScale(ctx, rng);
  const rotationY = (Math.floor(rng() * 4) & 3) * (Math.PI * 0.5);
  const geometry = groundGeometry(ctx.fixtures, ctx.rule.asset, scale);
  const box = ctx.resolver.ground([wx, wz], (rotationY * 180) / Math.PI, geometry);
  const [sx, , sz] = box.position;
  const gc = Math.floor((sx + half) / cell);
  const gr = Math.floor((sz + half) / cell);
  if (
    parent &&
    Math.hypot(sx - parent.position[0], sz - parent.position[2]) > ctx.rule.cluster!.radius
  )
    return null;
  const spacing = Math.max(1e-3, parent ? ctx.rule.cluster!.spacing : ctx.rule.minSpacing);
  if (hasTooCloseNeighbor(buckets, placed, gr, gc, sx, sz, spacing, cell)) return null;
  const hIdx = worldGridIndex(ctx.heightfield, sx, sz);
  const biome = WORLD_BIOME_IDS[ctx.biomes[hIdx]!]!;
  if (!matchesBiomeOrClimate(ctx.rule, biome, ctx.climates[hIdx]!)) return null;
  const asset = resolvePlacedAsset(ctx, sx, sz, biome);
  if (asset === null || ctx.policy.exclusionAt(sx, sz, asset) !== null) return null;
  if (ctx.streetObstacles.hits({ asset, position: [sx, 0, sz], scale: ctx.policy.maxScale })) {
    return null;
  }
  if (ctx.resolver.reserveAsset(ctx.rule.name, asset, box, geometry, scale)) {
    if (!retry || parent || !ctx.policy.blockStamped) return null;
    return retryNearby(ctx, sx, sz, (x, z) =>
      tryPlaceCandidate(ctx, x, z, buckets, placed, cell, rng, undefined, false),
    );
  }
  const key = `${gr}:${gc}`;
  const bucket = buckets.get(key) ?? [];
  bucket.push(placed.length);
  buckets.set(key, bucket);
  placed.push([sx, sz]);
  const inst: WorldScatterInstance = {
    scatterName: ctx.rule.name,
    asset,
    position: box.position,
    rotationY,
    scale,
    biome,
  };
  ctx.streetObstacles.add(scatterStreetObstacle(inst));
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
  const maxAttempts = Math.min(8000, Math.max(12, targetCount * 24));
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
  fixtures: FixtureCatalog = STANDARD_FIXTURES,
  shared?: PlacementResolver,
): readonly WorldScatterInstance[] => {
  const env: ScatterEnvironment = {
    settlements,
    roads,
    landUse,
    caves,
    pois,
    fixtures,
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
  const resolver =
    shared ?? new PlacementResolver({ ...env.heightfield, chunkSize: source.terrain.chunkSize });
  const policyFor = createScatterPolicies(env);
  const streetObstacles = createStreetTreeObstacleIndex(fixtures);
  return source.scatters.flatMap((rule) =>
    scatterSingleRule({
      ...env,
      resolver,
      fixtures,
      rule,
      policy: policyFor(rule),
      retries: { remaining: 8000 },
      ...(classifyTreeAsset(rule.asset).kind === 'palette' ? { palette: treeSpecies } : {}),
      streetObstacles,
      source,
      biomes,
      climates,
    }),
  );
};

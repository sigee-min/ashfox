import { createLazyValue } from '../../lazy';
import { hash2d } from '../../math/noise';
import { createMulberry32 } from '../../math/rng';
import type {
  WorldScatterAvoid,
  WorldScatterSpec,
  WorldSourceUnit,
} from '../../project/world/contract';
import type {
  WorldBiomeId,
  WorldCompiledCave,
  WorldCompiledPoi,
  WorldCompiledRoad,
  WorldCompiledSettlement,
  WorldHeightfield,
  WorldLandUseMask,
  WorldProduct,
  WorldScatterInstance,
} from './contract';
import {
  distToPlacementBox,
  isPointInPlacement,
  placementBounds,
  type PlacementBox,
} from './footprint';
import type { Growth } from './flora';
import {
  forestCrownIntersectsSettlement,
  hitsSettlementFootprint,
  isVillageOrBuildingLandUse,
  laneSegmentDistance,
  maskBox,
  scatterPropRadius,
} from './walkability';
import { fullLandUse, type LandUseView } from './walkability';
import { resolveNaturalPropAsset } from './flora';
import { PlacementResolver } from './placement';
import { groundGeometry, reserveScatter } from './placement';
import { growPlacementBox } from './footprint';
import { radiusBounds, roadClearanceIndex, WorldBoundsIndex } from './footprint';
import { worldLod0ColumnGrid } from './terrain';
import {
  classifyTreeAsset,
  isTreeAsset,
  pickTreePaletteSpecies,
  type TreeSpeciesId,
} from './flora';
import { sampleLanePoints } from './village/lanes';
import type { FixtureCatalog } from './contract';
import {
  createStreetTreeObstacleIndex,
  scatterStreetObstacle,
  type StreetTreeObstacleIndex,
} from './village/clearance';
import { createStreetScatterExclusion } from './village/dressing';
import { worldGridIndex } from './walkability';

// Keep touching candidates despite roundoff in rotated or translated bounds.
const EDGE_PAD = 1e-9;

type Contains = (x: number, z: number) => boolean;

const indexSettlements = (settlements: readonly WorldCompiledSettlement[]) => {
  const sites = new WorldBoundsIndex<Contains>();
  for (const site of settlements) {
    const [cx, cz] = site.at;
    const reach = site.safeZone + 1.5;
    sites.add(
      radiusBounds(cx, cz, reach + EDGE_PAD),
      (x, z) => Math.hypot(x - cx, z - cz) <= reach,
    );
    for (const mask of site.village?.exclusionMasks ?? []) {
      const box = maskBox(mask);
      sites.add(placementBounds(growPlacementBox(box, 1 + EDGE_PAD)), (x, z) =>
        isPointInPlacement(box, x, z, 1),
      );
    }
  }
  return sites;
};

const indexBuildings = (settlements: readonly WorldCompiledSettlement[]) => {
  const buildings = new WorldBoundsIndex<PlacementBox>();
  for (const site of settlements) {
    for (const box of site.placements) buildings.add(placementBounds(box), box);
  }
  return buildings;
};

// A finite authored scale can overflow when converted to a crown radius.
const near = (x: number, z: number, radius: number) =>
  radiusBounds(x, z, Math.min(Number.MAX_VALUE, radius + EDGE_PAD));

const avoidedPath = (
  paths: () => ReturnType<typeof roadClearanceIndex>,
  x: number,
  z: number,
  avoid: readonly WorldScatterAvoid[],
): 'roads' | 'routes' | null => {
  const checkRoad = avoid.includes('roads');
  const checkRoute = avoid.includes('routes');
  if (!checkRoad && !checkRoute) return null;
  for (const {
    value: { road, a, b, margin },
  } of paths().query(radiusBounds(x, z, 0))) {
    if (
      ((checkRoad && road.kind === 'road') || (checkRoute && road.kind === 'route')) &&
      laneSegmentDistance(x, z, a, b) <= margin
    )
      return road.kind === 'road' ? 'roads' : 'routes';
  }
  return null;
};

const indexOpenings = (caves: readonly WorldCompiledCave[]) => {
  const openings = new WorldBoundsIndex<WorldCompiledCave['openings'][number]>();
  for (const cave of caves) {
    for (const op of cave.openings)
      openings.add(radiusBounds(op.position[0], op.position[2], op.radius), op);
  }
  return openings;
};

const createScatterGeometry = (
  settlements: readonly WorldCompiledSettlement[],
  roads: readonly WorldCompiledRoad[],
  caves: readonly WorldCompiledCave[],
) => {
  const sites = createLazyValue(() => indexSettlements(settlements));
  const buildings = createLazyValue(() => indexBuildings(settlements));
  const paths = createLazyValue(() => roadClearanceIndex(roads));
  const openings = createLazyValue(() => indexOpenings(caves));
  return {
    hitsOpening: (x: number, z: number, r: number) =>
      openings().some(
        near(x, z, r + 2.2),
        (op) => Math.hypot(x - op.position[0], z - op.position[2]) <= op.radius + r + 2.2,
      ),
    hitsBuilding: (x: number, z: number, r: number) =>
      buildings().some(near(x, z, r + 0.75), (box) => distToPlacementBox(box, x, z) < r + 0.75),
    hitsSettlement: (x: number, z: number) =>
      sites().some(radiusBounds(x, z, 0), (contains) => contains(x, z)),
    avoidedPath: (x: number, z: number, avoid: readonly WorldScatterAvoid[]) =>
      avoidedPath(paths, x, z, avoid),
  };
};
/** Catalog trees (`TreeSpeciesMeta`) and natural families (`NaturalPropMeta`) fuse into voxels. */
const isBlockStampedScatterAsset = (growth: Growth, asset: string): boolean =>
  isTreeAsset(growth, asset) || resolveNaturalPropAsset(growth, asset) !== null;

type ScatterHeightfield = Pick<
  WorldHeightfield,
  | 'chunkSize'
  | 'size'
  | 'cellSize'
  | 'gridSize'
  | 'seaLevel'
  | 'heights'
  | 'normals'
  | 'riverMask'
  | 'waterLevel'
  | 'cavePortalMask'
>;

type ScatterEnvironment = Pick<WorldProduct, 'settlements' | 'roads' | 'landUse' | 'caves'> & {
  readonly growth: Growth;
  readonly treeSpecies?: readonly string[];
  readonly fixtures: FixtureCatalog;
  readonly heightfield: ScatterHeightfield;
  readonly pois?: readonly Pick<WorldCompiledPoi, 'asset' | 'position' | 'facingDeg' | 'scale'>[];
};

type ScatterExclusion =
  | WorldScatterAvoid
  | 'cave clearance'
  | 'building clearance'
  | 'land use'
  | 'forest crown intersects settlement'
  | 'street crown intersects settlement'
  | 'street crown clearance';

const mandatoryExclusion = (
  landUse: LandUseView,
  env: ScatterEnvironment,
  geometry: ReturnType<typeof createScatterGeometry>,
  wx: number,
  wz: number,
  hIdx: number,
  crownRadius: number,
): ScatterExclusion | null => {
  if (
    (env.heightfield.cavePortalMask[hIdx]! & 3) !== 0 ||
    geometry.hitsOpening(wx, wz, crownRadius)
  ) {
    return 'cave clearance';
  }
  if (geometry.hitsBuilding(wx, wz, crownRadius)) return 'building clearance';
  if (isVillageOrBuildingLandUse(landUse.sample(wx, wz))) return 'land use';
  return null;
};

const hitsWaterClearance = (hf: ScatterHeightfield, hIdx: number): boolean => {
  const h = hf.heights[hIdx]!;
  return h <= hf.seaLevel + 0.4 || hf.riverMask[hIdx]! > 0.1 || hf.waterLevel[hIdx]! >= h - 0.1;
};

const authoredExclusion = (
  env: ScatterEnvironment,
  geometry: ReturnType<typeof createScatterGeometry>,
  avoid: readonly WorldScatterAvoid[],
  wx: number,
  wz: number,
  hIdx: number,
): WorldScatterAvoid | null => {
  if (avoid.includes('settlements') && geometry.hitsSettlement(wx, wz)) {
    return 'settlements';
  }
  const path = geometry.avoidedPath(wx, wz, avoid);
  if (path) return path;
  if (avoid.includes('water') && hitsWaterClearance(env.heightfield, hIdx)) return 'water';
  return avoid.includes('cliffs') && env.heightfield.normals[hIdx * 3 + 1]! < 0.78
    ? 'cliffs'
    : null;
};

interface ScatterPolicy {
  readonly maxScale: number;
  readonly blockStamped: boolean;
  readonly exclusionAt: (wx: number, wz: number, asset: string) => ScatterExclusion | null;
}

/** Placement and audit share the first failed clearance check and fixed obstacle index. */
export const createScatterPolicies = (env: ScatterEnvironment) => {
  const landUse = fullLandUse(env.landUse);
  const geometry = createScatterGeometry(env.settlements, env.roads, env.caves);
  const streetExclusion = createLazyValue(() =>
    createStreetScatterExclusion(
      env.settlements,
      env.roads,
      env.pois ?? [],
      env.fixtures,
      env.growth,
      env.heightfield,
    ),
  );
  return (rule: WorldScatterSpec): ScatterPolicy => {
    const blockStamped = isBlockStampedScatterAsset(env.growth, rule.asset);
    const maxScale = blockStamped ? 1 : Math.max(1, rule.scaleRange[1]);
    // Reserve at least unit scale for clearance. Proximity never changes the authored draw.
    const crownRadius = scatterPropRadius(env.growth, rule.asset, env.treeSpecies) * maxScale;
    return {
      maxScale,
      blockStamped,
      exclusionAt: (wx, wz, asset) => {
        if (forestCrownIntersectsSettlement(env.growth, asset, wx, wz, env.settlements))
          return 'forest crown intersects settlement';
        const streetHit = streetExclusion()(asset, wx, wz, maxScale);
        if (streetHit) return streetHit;
        const hIdx = worldGridIndex(env.heightfield, wx, wz);
        return (
          mandatoryExclusion(landUse, env, geometry, wx, wz, hIdx, crownRadius) ??
          authoredExclusion(env, geometry, rule.avoid, wx, wz, hIdx)
        );
      },
    };
  };
};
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
  readonly profiles: import('./biome').TerrainProfiles;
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
  const { step } = worldLod0ColumnGrid(ctx.heightfield);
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
  const biome = ctx.profiles.biomes[ctx.biomes[hIdx]!]!.id;
  if (!matchesBiomeOrClimate(ctx.rule, biome, ctx.profiles.labels[ctx.climates[hIdx]!]!))
    return null;
  const asset = resolvePlacedAsset(ctx, sx, sz, biome);
  if (asset === null || ctx.policy.exclusionAt(sx, sz, asset) !== null) return null;
  if (ctx.streetObstacles.hits({ asset, position: [sx, 0, sz], scale: ctx.policy.maxScale })) {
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
  ctx.streetObstacles.add(scatterStreetObstacle(inst));
  return inst;
};

const scatterRoad = (
  ctx: ScatterCtx,
  place: (x: number, z: number) => WorldScatterInstance | null,
) => {
  const results: WorldScatterInstance[] = [];
  const radius =
    Math.hypot(...(ctx.fixtures[ctx.rule.asset]?.half ?? [0, 0])) * ctx.policy.maxScale;
  const bound = ctx.source.terrain.size / 2 - radius;
  let budget = 8000;
  for (const road of ctx.roads.filter((r) => r.kind === 'road')) {
    const offset = road.width / 2 + 2 + radius;
    for (const { at, dir } of sampleLanePoints(road, ctx.rule.minSpacing)) {
      if (!budget--) return results;
      const x = at[0] - dir[1] * offset;
      const z = at[1] + dir[0] * offset;
      if (Math.max(Math.abs(x), Math.abs(z)) > bound) continue;
      const inst = place(x, z);
      if (inst) results.push(inst);
    }
  }
  return results;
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
  if (ctx.rule.along)
    return scatterRoad(ctx, (x, z) =>
      tryPlaceCandidate(ctx, x, z, buckets, placed, cell, rng, undefined, false),
    );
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
  profiles: import('./biome').TerrainProfiles,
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
  growth: import('./flora').Growth,
  pois: readonly Pick<WorldCompiledPoi, 'asset' | 'position' | 'facingDeg' | 'scale'>[],
  fixtures: FixtureCatalog,
  shared?: PlacementResolver,
): readonly WorldScatterInstance[] => {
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
  return source.scatters.flatMap((rule) =>
    scatterSingleRule({
      ...env,
      resolver,
      fixtures,
      rule,
      policy: policyFor(rule),
      retries: { remaining: 8000 },
      ...(classifyTreeAsset(growth, rule.asset).kind === 'palette' ? { palette: treeSpecies } : {}),
      streetObstacles,
      source,
      profiles,
      biomes,
      climates,
    }),
  );
};

import {
  WORLD_ROAD_SURFACES,
  type WorldScatterAvoid,
  type WorldScatterSpec,
  type WorldSettlementSpec,
  type WorldSourceUnit,
  type WorldWaypointRef,
} from '../../project/world/contract';
import { routeAndGradePath } from './astar';
import {
  WORLD_BIOME_IDS,
  type WorldBiomeId,
  type WorldBridgeMarker,
  type WorldCompiledRoad,
  type WorldCompiledSettlement,
  type WorldRiver,
  type WorldScatterInstance,
} from './contract';
import {
  clamp01,
  createRng,
  gridWorldCoord,
  sampleGridBilinear,
  sampleVoxelColumnElevation,
  smoothstep,
} from './noise';

export interface SettlementLayoutResult {
  readonly settlements: readonly WorldCompiledSettlement[];
  readonly roads: readonly WorldCompiledRoad[];
  readonly bridges: readonly WorldBridgeMarker[];
  readonly lockedPads: Uint8Array;
}

const resolveWaypointPos = (
  ref: WorldWaypointRef,
  anchors: ReadonlyMap<string, readonly [number, number]>,
): readonly [number, number] => (ref.kind === 'point' ? ref.at : (anchors.get(ref.name) ?? [0, 0]));

const applyPadFlattenDisk = (
  at: readonly [number, number],
  flatRadius: number,
  outerRadius: number,
  padElevation: number,
  heights: Float32Array,
  lockedPads: Uint8Array,
  gridSize: number,
  size: number,
): void => {
  for (let gz = 0; gz < gridSize; gz += 1) {
    const wz = gridWorldCoord(gz, gridSize, size);
    if (Math.abs(wz - at[1]) > outerRadius) continue;
    for (let gx = 0; gx < gridSize; gx += 1) {
      const wx = gridWorldCoord(gx, gridSize, size);
      const dist = Math.hypot(wx - at[0], wz - at[1]);
      if (dist > outerRadius) continue;
      const idx = gz * gridSize + gx;
      if (dist <= flatRadius) {
        heights[idx] = padElevation;
        lockedPads[idx] = 1;
      } else {
        const t = smoothstep(outerRadius, flatRadius, dist);
        heights[idx] = heights[idx]! * (1 - t) + padElevation * t;
      }
    }
  }
};

const flattenSingleSettlement = (
  spec: WorldSettlementSpec,
  heights: Float32Array,
  lockedPads: Uint8Array,
  gridSize: number,
  size: number,
  seaLevel: number,
): WorldCompiledSettlement => {
  const rawCenterH = sampleGridBilinear(heights, gridSize, size, spec.at[0], spec.at[1]);
  const padElevation = Math.round(
    spec.flatten.elevation !== undefined
      ? spec.flatten.elevation
      : Math.max(rawCenterH, seaLevel + 2),
  );
  let maxHalfFootprint = 0;
  for (const p of spec.places) {
    const r =
      Math.hypot(p.offset[0], p.offset[2]) + Math.hypot(p.footprint[0], p.footprint[1]) * 0.5;
    maxHalfFootprint = Math.max(maxHalfFootprint, r);
  }
  const flatRadius = Math.max(spec.radius, maxHalfFootprint + 2);
  applyPadFlattenDisk(
    spec.at,
    flatRadius,
    flatRadius + spec.flatten.blend,
    padElevation,
    heights,
    lockedPads,
    gridSize,
    size,
  );
  const placements = spec.places.map((p) => ({
    settlement: spec.name,
    structure: p.structure,
    alias: p.alias,
    position: [
      spec.at[0] + p.offset[0],
      padElevation + p.offset[1],
      spec.at[1] + p.offset[2],
    ] as const,
    facingDeg: p.facingDeg,
    footprint: p.footprint,
    padElevation,
    maxClearanceDelta: 0,
  }));
  return {
    name: spec.name,
    at: spec.at,
    radius: flatRadius,
    safeZone: Math.max(spec.safeZone, flatRadius),
    padElevation,
    placements,
  };
};

const compilePathEntry = (
  item: WorldSourceUnit['roads'][number] | WorldSourceUnit['routes'][number],
  kind: 'road' | 'route',
  anchors: ReadonlyMap<string, readonly [number, number]>,
  source: WorldSourceUnit,
  heights: Float32Array,
  roadMask: Float32Array,
  roadSurface: Uint8Array,
  riverMask: Float32Array,
  rivers: readonly WorldRiver[],
  lockedPads: Uint8Array,
  gridSize: number,
  cellSize: number,
) => {
  const routeKind = 'kind' in item ? item.kind : undefined;
  const waypoints = [item.from, ...item.through, item.to].map((w) =>
    resolveWaypointPos(w, anchors),
  );
  const surfaceIndex = Math.max(0, WORLD_ROAD_SURFACES.indexOf(item.surface));
  const routed = routeAndGradePath({
    name: item.name,
    waypoints,
    width: item.width,
    maxSlope: item.maxSlope,
    gradeTerrain: routeKind !== 'ferry',
    seaLevel: source.terrain.seaLevel,
    heights,
    roadMask,
    roadSurface,
    surfaceIndex,
    riverMask,
    rivers,
    lockedPads,
    gridSize,
    size: source.terrain.size,
    cellSize,
  });
  const road: WorldCompiledRoad = {
    name: item.name,
    kind,
    ...(routeKind ? { routeKind } : {}),
    surface: item.surface,
    width: item.width,
    maxSlopeLimit: item.maxSlope,
    actualMaxSlope: routed.actualMaxSlope,
    points: routed.points,
  };
  return { road, bridges: routed.bridges };
};

/** Flattens settlement pads and routes/grades all roads and routes with bridge markers. */
export const compileSettlementsAndRoads = (
  source: WorldSourceUnit,
  heights: Float32Array,
  roadMask: Float32Array,
  roadSurface: Uint8Array,
  riverMask: Float32Array,
  rivers: readonly WorldRiver[],
  gridSize: number,
  cellSize: number,
): SettlementLayoutResult => {
  const lockedPads = new Uint8Array(gridSize * gridSize);
  const settlements = source.settlements.map((s) =>
    flattenSingleSettlement(
      s,
      heights,
      lockedPads,
      gridSize,
      source.terrain.size,
      source.terrain.seaLevel,
    ),
  );
  const anchors = new Map<string, readonly [number, number]>();
  for (const r of source.regions) anchors.set(r.name, r.at);
  for (const s of source.settlements) anchors.set(s.name, s.at);

  const roads: WorldCompiledRoad[] = [];
  const bridges: WorldBridgeMarker[] = [];
  const entries = [
    ...source.roads.map((item) => ({ item, kind: 'road' as const })),
    ...source.routes.map((item) => ({ item, kind: 'route' as const })),
  ];
  for (const { item, kind } of entries) {
    const res = compilePathEntry(
      item,
      kind,
      anchors,
      source,
      heights,
      roadMask,
      roadSurface,
      riverMask,
      rivers,
      lockedPads,
      gridSize,
      cellSize,
    );
    roads.push(res.road);
    bridges.push(...res.bridges);
  }
  return { settlements, roads, bridges, lockedPads };
};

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

const isAvoided = (
  wx: number,
  wz: number,
  hIdx: number,
  avoid: readonly WorldScatterAvoid[],
  settlements: readonly WorldCompiledSettlement[],
  roads: readonly WorldCompiledRoad[],
  heights: Float32Array,
  normals: Float32Array,
  riverMask: Float32Array,
  waterLevel: Float32Array,
  seaLevel: number,
): boolean => {
  if (avoid.includes('settlements')) {
    if (settlements.some((s) => Math.hypot(wx - s.at[0], wz - s.at[1]) <= s.safeZone + 1.5))
      return true;
  }
  if (hitsAvoidedPath(wx, wz, avoid, roads)) return true;
  if (avoid.includes('water')) {
    const h = heights[hIdx]!;
    if (h <= seaLevel + 0.4 || riverMask[hIdx]! > 0.1 || waterLevel[hIdx]! >= h - 0.1) return true;
  }
  return avoid.includes('cliffs') && normals[hIdx * 3 + 1]! < 0.78;
};

const matchesBiomeOrClimate = (
  rule: WorldScatterSpec,
  biome: WorldBiomeId,
  climateIdx: number,
): boolean => {
  const biomeOk =
    rule.biomes.includes('any') ||
    rule.biomes.some((b) => biome === b || biome.includes(b) || b.includes(biome));
  const climateName =
    ['tundra', 'temperate', 'arid', 'tropical', 'volcanic'][climateIdx] ?? 'temperate';
  return biomeOk && (rule.climates.length === 0 || rule.climates.includes(climateName as never));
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
): boolean => {
  for (let dr = -2; dr <= 2; dr += 1) {
    for (let dc = -2; dc <= 2; dc += 1) {
      if (bucketHitsTooClose(buckets.get(`${gr + dr}:${gc + dc}`), placed, wx, wz, spacing))
        return true;
    }
  }
  return false;
};

interface ScatterCtx {
  readonly rule: WorldScatterSpec;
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
}

const tryPlaceCandidate = (
  ctx: ScatterCtx,
  wx: number,
  wz: number,
  buckets: Map<string, number[]>,
  placed: [number, number][],
  cell: number,
  rng: () => number,
): WorldScatterInstance | null => {
  const { size, seaLevel } = ctx.source.terrain;
  const half = size * 0.5;
  const gc = Math.floor((wx + half) / cell);
  const gr = Math.floor((wz + half) / cell);
  if (hasTooCloseNeighbor(buckets, placed, gr, gc, wx, wz, ctx.rule.minSpacing)) return null;
  const cellM = size / (ctx.gridSize - 1);
  const gx = Math.max(0, Math.min(ctx.gridSize - 1, Math.round((wx + half) / cellM)));
  const gz = Math.max(0, Math.min(ctx.gridSize - 1, Math.round((wz + half) / cellM)));
  const hIdx = gz * ctx.gridSize + gx;
  const biome = WORLD_BIOME_IDS[ctx.biomes[hIdx]!]!;
  if (!matchesBiomeOrClimate(ctx.rule, biome, ctx.climates[hIdx]!)) return null;
  const avoided = isAvoided(
    wx,
    wz,
    hIdx,
    ctx.rule.avoid,
    ctx.settlements,
    ctx.roads,
    ctx.heights,
    ctx.normals,
    ctx.riverMask,
    ctx.waterLevel,
    seaLevel,
  );
  if (avoided) return null;
  const key = `${gr}:${gc}`;
  const bucket = buckets.get(key) ?? [];
  bucket.push(placed.length);
  buckets.set(key, bucket);
  placed.push([wx, wz]);
  const [sMin, sMax] = ctx.rule.scaleRange;
  const elevation = sampleVoxelColumnElevation(
    ctx.heights,
    ctx.gridSize,
    size,
    ctx.source.terrain.chunkSize,
    wx,
    wz,
  );
  return {
    scatterName: ctx.rule.name,
    asset: ctx.rule.asset,
    position: [wx, elevation, wz],
    rotationY: rng() * Math.PI * 2,
    scale: sMin + rng() * (sMax - sMin),
    biome,
  };
};

const scatterSingleRule = (ctx: ScatterCtx): WorldScatterInstance[] => {
  if (ctx.rule.density <= 0) return [];
  const { size, seed } = ctx.source.terrain;
  const rng = createRng(seed + ctx.rule.seedOffset * 4099);
  const cell = Math.max(1e-6, ctx.rule.minSpacing / Math.SQRT2);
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
    if (inst) results.push(inst);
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
): readonly WorldScatterInstance[] =>
  source.scatters.flatMap((rule) =>
    scatterSingleRule({
      rule,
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
    }),
  );

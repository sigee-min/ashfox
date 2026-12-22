import { pcgNormZero } from '../../../../../library/sdk/spec/pcgTile';
import { D8_DIST, D8_DX, D8_DZ, PcgConstraintError, type PcgFieldTileCoord } from './graph';
import {
  type PcgMacroSummary,
  type PcgRegionPlan,
  assertSupportedRadius,
  collectOneRingIds,
  digestCanonical,
  macroFeatureSupportDigest,
  tileKey,
} from './plan';
import {
  type PcgRegionTile,
  combineSupportDigest,
  computeOneRingSupportDigests,
} from './ownership';

const DEFAULT_RIVER_FLUX_THRESHOLD = 4.5;

export interface PcgCacheOptions {
  readonly supportRadius?: number;
  readonly riverFluxThreshold?: number;
}

const resolveWaterDigest = (value: number | undefined, subject: string): string => {
  const raw = value === undefined ? DEFAULT_RIVER_FLUX_THRESHOLD : value;
  if (!Number.isFinite(raw)) {
    throw new PcgConstraintError(
      'invalid_river_flux_threshold',
      subject,
      { file: subject, line: 1, column: 1 },
      `riverFluxThreshold must be finite; received ${String(raw)}`,
    );
  }
  return digestCanonical({ riverFluxThreshold: String(pcgNormZero(raw)) });
};

export type PcgDirtyReason =
  | 'config'
  | 'macro_upstream'
  | 'watershed_downstream'
  | 'route'
  | 'parcel'
  | 'cave'
  | 'species'
  | 'archetype'
  | 'water'
  | 'uncached';

export interface PcgDirtyClosure {
  readonly dirtyKeys: readonly string[];
  readonly dirtyCoords: readonly PcgFieldTileCoord[];
  readonly reasons: Readonly<Record<string, readonly PcgDirtyReason[]>>;
  readonly dirtyCoarseCells: number;
  readonly downstreamCoarseCells: number;
}

export type PcgRegionCache = ReadonlyMap<string, PcgRegionTile>;

export interface PcgIncrementalResult {
  readonly tiles: readonly PcgRegionTile[];
  readonly cache: PcgRegionCache;
  readonly closure: PcgDirtyClosure;
  readonly rebuiltKeys: readonly string[];
  readonly reusedKeys: readonly string[];
}

const EPS = 1e-6;

const addReason = (
  reasons: Map<string, Set<PcgDirtyReason>>,
  key: string,
  reason: PcgDirtyReason,
): void => {
  let set = reasons.get(key);
  if (!set) {
    set = new Set();
    reasons.set(key, set);
  }
  set.add(reason);
};

const computeDownstreamIndex = (summary: PcgMacroSummary, seaLevel: number): Int32Array => {
  const { width: w, height: h, spillLevel } = summary;
  const count = w * h;
  const downstream = new Int32Array(count).fill(-1);
  for (let z = 1; z < h - 1; z += 1) {
    for (let x = 1; x < w - 1; x += 1) {
      const i = z * w + x;
      if (spillLevel[i]! <= seaLevel) continue;
      let bestSlope = 0;
      let best = -1;
      for (let d = 0; d < 8; d += 1) {
        const ni = (z + D8_DZ[d]!) * w + (x + D8_DX[d]!);
        const slope = (spillLevel[i]! - spillLevel[ni]!) / D8_DIST[d]!;
        if (slope > bestSlope) {
          bestSlope = slope;
          best = ni;
        }
      }
      downstream[i] = best;
    }
  }
  return downstream;
};

const sameSummaryGrid = (a: PcgMacroSummary, b: PcgMacroSummary): boolean =>
  a.width === b.width &&
  a.height === b.height &&
  a.step === b.step &&
  a.minX === b.minX &&
  a.minZ === b.minZ;

const diffCoarseWatersheds = (
  prevPlan: PcgRegionPlan,
  nextPlan: PcgRegionPlan,
): { readonly direct: Set<number>; readonly downstream: Set<number> } => {
  const direct = new Set<number>();
  const downstream = new Set<number>();
  const a = prevPlan.macroSummary;
  const b = nextPlan.macroSummary;
  if (!a || !b || a.digest === b.digest || !sameSummaryGrid(a, b)) return { direct, downstream };
  const count = a.width * a.height;
  for (let i = 0; i < count; i += 1) {
    if (
      Math.abs(a.elevation[i]! - b.elevation[i]!) > EPS ||
      Math.abs(a.spillLevel[i]! - b.spillLevel[i]!) > EPS ||
      Math.abs(a.flux[i]! - b.flux[i]!) > EPS ||
      a.outletIdx[i]! !== b.outletIdx[i]! ||
      a.divideMask[i]! !== b.divideMask[i]! ||
      Math.abs(a.horizonMaxSlope[i]! - b.horizonMaxSlope[i]!) > EPS
    ) {
      direct.add(i);
    }
  }
  const downA = computeDownstreamIndex(a, prevPlan.tileConfig.seaLevel);
  const downB = computeDownstreamIndex(b, nextPlan.tileConfig.seaLevel);
  const visited = new Set<number>(direct);
  const queue = [...direct];
  for (let head = 0; head < queue.length; head += 1) {
    const idx = queue[head]!;
    for (const next of [downA[idx]!, downB[idx]!]) {
      if (next >= 0 && !visited.has(next)) {
        visited.add(next);
        downstream.add(next);
        queue.push(next);
      }
    }
  }
  return { direct, downstream };
};

const markTilesOverlappingBox = (
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
  tileSize: number,
  coordMap: ReadonlyMap<string, PcgFieldTileCoord>,
  reasons: Map<string, Set<PcgDirtyReason>>,
  reason: PcgDirtyReason,
): void => {
  // Expand by 1-ring tile budget because tile evaluation consumes its immediate 1-ring support.
  const tx0 = Math.floor(minX / tileSize) - 1;
  const tx1 = Math.floor(maxX / tileSize) + 1;
  const tz0 = Math.floor(minZ / tileSize) - 1;
  const tz1 = Math.floor(maxZ / tileSize) + 1;
  for (const [key, c] of coordMap) {
    if (c.tx >= tx0 && c.tx <= tx1 && c.tz >= tz0 && c.tz <= tz1) {
      addReason(reasons, key, reason);
    }
  }
};

const markCoarseCells = (
  cells: ReadonlySet<number>,
  summary: PcgMacroSummary,
  tileSize: number,
  coordMap: ReadonlyMap<string, PcgFieldTileCoord>,
  reasons: Map<string, Set<PcgDirtyReason>>,
  reason: PcgDirtyReason,
): void => {
  for (const idx of cells) {
    const gx = idx % summary.width;
    const gz = (idx - gx) / summary.width;
    const minX = summary.minX + (gx - 0.5) * summary.step;
    const maxX = summary.minX + (gx + 0.5) * summary.step;
    const minZ = summary.minZ + (gz - 0.5) * summary.step;
    const maxZ = summary.minZ + (gz + 0.5) * summary.step;
    markTilesOverlappingBox(minX, maxX, minZ, maxZ, tileSize, coordMap, reasons, reason);
  }
};

const diffRoutes = (
  prevPlan: PcgRegionPlan,
  nextPlan: PcgRegionPlan,
  coordMap: ReadonlyMap<string, PcgFieldTileCoord>,
  reasons: Map<string, Set<PcgDirtyReason>>,
): void => {
  const ids = new Set([
    ...prevPlan.inputDigests.routes.keys(),
    ...nextPlan.inputDigests.routes.keys(),
  ]);
  for (const id of ids) {
    if (prevPlan.inputDigests.routes.get(id) === nextPlan.inputDigests.routes.get(id)) continue;
    for (const plan of [prevPlan, nextPlan]) {
      const c = plan.routesById.get(id);
      if (!c) continue;
      const pad = c.width * 0.5 + c.shoulder;
      markTilesOverlappingBox(
        c.bounds.minX - pad,
        c.bounds.maxX + pad,
        c.bounds.minZ - pad,
        c.bounds.maxZ + pad,
        plan.tileSize,
        coordMap,
        reasons,
        'route',
      );
    }
  }
};

const diffParcels = (
  prevPlan: PcgRegionPlan,
  nextPlan: PcgRegionPlan,
  coordMap: ReadonlyMap<string, PcgFieldTileCoord>,
  reasons: Map<string, Set<PcgDirtyReason>>,
): void => {
  const ids = new Set([
    ...prevPlan.inputDigests.parcels.keys(),
    ...nextPlan.inputDigests.parcels.keys(),
  ]);
  for (const id of ids) {
    if (prevPlan.inputDigests.parcels.get(id) === nextPlan.inputDigests.parcels.get(id)) continue;
    for (const plan of [prevPlan, nextPlan]) {
      const p = plan.parcelsById.get(id);
      if (!p) continue;
      const pad = Math.hypot(p.footprint[0], p.footprint[1]) * 0.5 + p.setback + p.padFalloff;
      markTilesOverlappingBox(
        p.position[0] - pad,
        p.position[0] + pad,
        p.position[1] - pad,
        p.position[1] + pad,
        plan.tileSize,
        coordMap,
        reasons,
        'parcel',
      );
    }
  }
};

const diffCaves = (
  prevPlan: PcgRegionPlan,
  nextPlan: PcgRegionPlan,
  coordMap: ReadonlyMap<string, PcgFieldTileCoord>,
  reasons: Map<string, Set<PcgDirtyReason>>,
): void => {
  const ids = new Set([
    ...prevPlan.inputDigests.caves.keys(),
    ...nextPlan.inputDigests.caves.keys(),
  ]);
  for (const id of ids) {
    if (prevPlan.inputDigests.caves.get(id) === nextPlan.inputDigests.caves.get(id)) continue;
    for (const plan of [prevPlan, nextPlan]) {
      const cv = plan.cavesById.get(id);
      if (!cv) continue;
      markTilesOverlappingBox(
        cv.minX,
        cv.maxX,
        cv.minZ,
        cv.maxZ,
        plan.tileSize,
        coordMap,
        reasons,
        'cave',
      );
    }
  }
};

const canonicalCoords = (coords: readonly PcgFieldTileCoord[]): Map<string, PcgFieldTileCoord> => {
  const map = new Map<string, PcgFieldTileCoord>();
  const sorted = [...coords].sort((a, b) => a.tz - b.tz || a.tx - b.tx);
  for (const c of sorted) map.set(tileKey(c.tx, c.tz), c);
  return map;
};

/**
 * Computes the exact dirty tile closure between two immutable plans, propagating upstream terrain
 * and drainage changes along downstream watershed flow paths without scanning any fine grid.
 */
export const computePcgDirtyClosure = (
  prevPlan: PcgRegionPlan,
  nextPlan: PcgRegionPlan,
  coords: readonly PcgFieldTileCoord[],
): PcgDirtyClosure => {
  const coordMap = canonicalCoords(coords);
  const reasons = new Map<string, Set<PcgDirtyReason>>();
  const sameGrid =
    (!prevPlan.macroSummary && !nextPlan.macroSummary) ||
    (prevPlan.macroSummary !== undefined &&
      nextPlan.macroSummary !== undefined &&
      sameSummaryGrid(prevPlan.macroSummary, nextPlan.macroSummary));
  if (prevPlan.inputDigests.config !== nextPlan.inputDigests.config || !sameGrid) {
    for (const key of coordMap.keys()) addReason(reasons, key, 'config');
    return finalizeClosure(coordMap, reasons, 0, 0);
  }
  const { direct, downstream } = diffCoarseWatersheds(prevPlan, nextPlan);
  if (nextPlan.macroSummary) {
    markCoarseCells(
      direct,
      nextPlan.macroSummary,
      nextPlan.tileSize,
      coordMap,
      reasons,
      'macro_upstream',
    );
    markCoarseCells(
      downstream,
      nextPlan.macroSummary,
      nextPlan.tileSize,
      coordMap,
      reasons,
      'watershed_downstream',
    );
  }
  for (const [key, c] of coordMap) {
    if (macroFeatureSupportDigest(prevPlan, c) !== macroFeatureSupportDigest(nextPlan, c)) {
      addReason(reasons, key, 'macro_upstream');
    }
  }
  diffRoutes(prevPlan, nextPlan, coordMap, reasons);
  diffParcels(prevPlan, nextPlan, coordMap, reasons);
  diffCaves(prevPlan, nextPlan, coordMap, reasons);
  if (prevPlan.inputDigests.species !== nextPlan.inputDigests.species) {
    for (const key of coordMap.keys()) addReason(reasons, key, 'species');
  }
  if (prevPlan.inputDigests.archetypes !== nextPlan.inputDigests.archetypes) {
    for (const [key, c] of coordMap) {
      if (
        collectOneRingIds(nextPlan.spatialPartition, c).parcelIds.length > 0 ||
        collectOneRingIds(prevPlan.spatialPartition, c).parcelIds.length > 0
      ) {
        addReason(reasons, key, 'archetype');
      }
    }
  }
  return finalizeClosure(coordMap, reasons, direct.size, downstream.size);
};

const finalizeClosure = (
  coordMap: ReadonlyMap<string, PcgFieldTileCoord>,
  reasons: ReadonlyMap<string, ReadonlySet<PcgDirtyReason>>,
  dirtyCoarseCells: number,
  downstreamCoarseCells: number,
): PcgDirtyClosure => {
  const dirtyKeys: string[] = [];
  const dirtyCoords: PcgFieldTileCoord[] = [];
  const outReasons: Record<string, readonly PcgDirtyReason[]> = {};
  for (const [key, c] of coordMap) {
    const r = reasons.get(key);
    if (!r || r.size === 0) continue;
    dirtyKeys.push(key);
    dirtyCoords.push(c);
    outReasons[key] = [...r].sort();
  }
  return {
    dirtyKeys,
    dirtyCoords,
    reasons: outReasons,
    dirtyCoarseCells,
    downstreamCoarseCells,
  };
};

const incompatibleReasons = (
  plan: PcgRegionPlan,
  coord: PcgFieldTileCoord,
  cached: PcgRegionTile,
  waterDigest: string,
): readonly PcgDirtyReason[] => {
  const sup = cached.supportDigest;
  const tileVerts = plan.tileConfig.tileCells + 1;
  if (
    !sup ||
    !sup.config ||
    cached.coord.tx !== pcgNormZero(coord.tx) ||
    cached.coord.tz !== pcgNormZero(coord.tz) ||
    cached.tileSize !== plan.tileSize ||
    cached.tileVerts !== tileVerts ||
    cached.heightField?.heights.length !== tileVerts * tileVerts ||
    sup.config !== plan.inputDigests.config
  ) {
    return ['config'];
  }
  const out: PcgDirtyReason[] = [];
  if (sup.water !== waterDigest) out.push('water');
  if (
    !sup.macroPad ||
    sup.summary !== plan.inputDigests.macroSummary ||
    sup.macroInputs !== macroFeatureSupportDigest(plan, coord)
  ) {
    out.push('macro_upstream');
  }
  if (sup.ecology !== plan.inputDigests.species) out.push('species');
  const oneRing = computeOneRingSupportDigests(
    plan,
    collectOneRingIds(plan.spatialPartition, coord),
  );
  if (sup.routes !== oneRing.routes) out.push('route');
  if (sup.parcels !== oneRing.parcels) out.push('parcel');
  if (sup.caves !== oneRing.caves) out.push('cave');
  if (sup.archetypes !== oneRing.archetypes) out.push('archetype');
  if (
    out.length === 0 &&
    sup.combined !==
      combineSupportDigest(
        cached.coord,
        sup.config,
        sup.macroPad,
        sup.summary,
        oneRing,
        sup.ecology,
        sup.water,
      )
  ) {
    out.push('config');
  }
  return out.sort();
};

/**
 * Incrementally updates a bounded tile cache by evaluating only dirty or uncached requested tiles
 * and reusing untouched cached tiles verbatim. Drops tiles outside `coords` to bound memory.
 */
export const updatePcgRegionCache = (
  prevPlan: PcgRegionPlan,
  nextPlan: PcgRegionPlan,
  cache: PcgRegionCache,
  coords: readonly PcgFieldTileCoord[],
  evaluateTile: (plan: PcgRegionPlan, coord: PcgFieldTileCoord) => PcgRegionTile,
  options: PcgCacheOptions = {},
): PcgIncrementalResult => {
  assertSupportedRadius(options.supportRadius ?? nextPlan.supportRadius, nextPlan.worldId);
  assertSupportedRadius(nextPlan.tileConfig.halo, `${nextPlan.worldId}.tileConfig.halo`);
  const waterDigest = resolveWaterDigest(options.riverFluxThreshold, nextPlan.worldId);
  const coordMap = canonicalCoords(coords);
  const closure = computePcgDirtyClosure(prevPlan, nextPlan, [...coordMap.values()]);
  const dirtySet = new Set(closure.dirtyKeys);
  const reasons: Record<string, readonly PcgDirtyReason[]> = { ...closure.reasons };
  const nextCache = new Map<string, PcgRegionTile>();
  const tiles: PcgRegionTile[] = [];
  const rebuiltKeys: string[] = [];
  const reusedKeys: string[] = [];
  for (const [key, c] of coordMap) {
    const cached = cache.get(key);
    const mismatch = cached ? incompatibleReasons(nextPlan, c, cached, waterDigest) : [];
    const isDirty = dirtySet.has(key);
    if (cached && !isDirty && mismatch.length === 0) {
      nextCache.set(key, cached);
      tiles.push(cached);
      reusedKeys.push(key);
    } else {
      dirtySet.add(key);
      if (!cached && !isDirty) reasons[key] = ['uncached'];
      else if (cached && mismatch.length > 0) {
        reasons[key] = [...new Set([...(reasons[key] ?? []), ...mismatch])].sort();
      }
      const tile = evaluateTile(nextPlan, c);
      nextCache.set(key, tile);
      tiles.push(tile);
      rebuiltKeys.push(key);
    }
  }
  const finalDirtyKeys = [...coordMap.keys()].filter((k) => dirtySet.has(k));
  return {
    tiles,
    cache: nextCache,
    closure: {
      dirtyKeys: finalDirtyKeys,
      dirtyCoords: finalDirtyKeys.map((k) => coordMap.get(k)!),
      reasons,
      dirtyCoarseCells: closure.dirtyCoarseCells,
      downstreamCoarseCells: closure.downstreamCoarseCells,
    },
    rebuiltKeys,
    reusedKeys,
  };
};

/**
 * Compact cross-tile region summaries (light, navigation, occlusion) and
 * incremental HLOD reduction adapters reusing #3483 complete tile equality
 * from `pyramid.ts` with shared exterior proxies (no building meshes in terrain).
 */

import { getArtDirectionMaterial } from '../../../../../../../library/sdk/spec/artDirection';
import {
  encodePcgCanonicalJson,
  pcgSha256Hex,
  type PcgBounds3,
  type PcgVec3,
} from '../../../../../../../library/sdk/spec/pcgTile';
import {
  PCG_OCCUPANCY_FLAGS,
  type PcgRegionTile,
  type PcgSeamSide,
} from '../../../../../compiler/world/pcg/ownership';
import {
  buildHlodPyramid,
  updateHlodLeaf,
  type PcgHlodBuildResult,
  type PcgHlodOptions,
  type PcgHlodTile,
  type PcgLandmarkInput,
  type PcgLandmarkProxy,
  type PcgTileSummary,
} from './pyramid';
import { pcgChildCoords, pcgParentCoord, pcgTileKey, type PcgTileCoord } from './seams';
import { PCG_CONTACT_RANGE_M, type PcgFieldSample, type PcgFieldSampler } from './weathering';

const HLOD_LEAF_SPAN_M = 64;

/** Fixed-size summary retained across tiles for light, navigation and occlusion only. */
export interface PcgRegionSummary {
  readonly tx: number;
  readonly tz: number;
  readonly boundsMin: PcgVec3;
  readonly boundsMax: PcgVec3;
  readonly meanHeightM: number;
  readonly maxHeightM: number;
  readonly meanSunExposure: number;
  readonly meanOcclusion: number;
  readonly navigableRatio: number;
  readonly portalCount: number;
  readonly seamDigests: Readonly<Record<PcgSeamSide, string>>;
  readonly landmarkProxies: readonly PcgLandmarkProxy[];
  readonly outputDigest: string;
  readonly digest: string;
}

/** Projects an evaluated region tile down to a compact fixed-size summary (drops raw arrays). */
export const summarizeRegionTile = (
  tile: PcgRegionTile,
  landmarkProxies: readonly PcgLandmarkProxy[] = [],
): PcgRegionSummary => {
  const n = Math.max(1, tile.parcelField.heights.length);
  let hSum = 0;
  let hMax = -Infinity;
  let sunSum = 0;
  let occSum = 0;
  let walkCount = 0;
  for (let i = 0; i < tile.parcelField.heights.length; i += 1) {
    const h = tile.parcelField.heights[i]!;
    hSum += h;
    if (h > hMax) hMax = h;
    const sun = tile.climate.sunExposure[i]!;
    sunSum += sun;
    occSum += 1 - sun * (1 - tile.treeShade[i]! * 0.5);
    const f = tile.occupancyField.flags[i]!;
    if (
      ((f & PCG_OCCUPANCY_FLAGS.WATER) === 0 || (f & PCG_OCCUPANCY_FLAGS.BRIDGE) !== 0) &&
      (f & PCG_OCCUPANCY_FLAGS.PARCEL) === 0
    ) {
      walkCount += 1;
    }
  }
  const seamDigests: Record<PcgSeamSide, string> = {
    north: tile.seams.north.digest,
    south: tile.seams.south.digest,
    east: tile.seams.east.digest,
    west: tile.seams.west.digest,
  };
  const body = {
    tx: tile.coord.tx,
    tz: tile.coord.tz,
    boundsMin: tile.boundsMin,
    boundsMax: tile.boundsMax,
    meanHeightM: hSum / n,
    maxHeightM: Number.isFinite(hMax) ? hMax : 0,
    meanSunExposure: sunSum / n,
    meanOcclusion: occSum / n,
    navigableRatio: walkCount / n,
    portalCount: tile.portals.length,
    seamDigests,
    landmarkProxies: [...landmarkProxies].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    outputDigest: tile.outputDigest,
  };
  return { ...body, digest: pcgSha256Hex(encodePcgCanonicalJson(body)) };
};

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

const sampleGridBilinear = (
  arr: Float32Array,
  res: number,
  u: number,
  v: number,
  stride = 1,
  channel = 0,
): number => {
  const cx = Math.max(0, Math.min(res, u));
  const cz = Math.max(0, Math.min(res, v));
  const x0 = Math.min(Math.max(0, res - 1), Math.floor(cx));
  const z0 = Math.min(Math.max(0, res - 1), Math.floor(cz));
  const x1 = Math.min(res, x0 + 1);
  const z1 = Math.min(res, z0 + 1);
  const tx = cx - x0;
  const tz = cz - z0;
  const w = res + 1;
  const v00 = arr[(z0 * w + x0) * stride + channel]!;
  const v10 = arr[(z0 * w + x1) * stride + channel]!;
  const v01 = arr[(z1 * w + x0) * stride + channel]!;
  const v11 = arr[(z1 * w + x1) * stride + channel]!;
  return (v00 + (v10 - v00) * tx) * (1 - tz) + (v01 + (v11 - v01) * tx) * tz;
};

const ROCK_MAT = getArtDirectionMaterial('terrain_rock');
const SNOW_MAT = getArtDirectionMaterial('terrain_snow');
const FOREST_MAT = getArtDirectionMaterial('foliage_canopy');
const MEADOW_MAT = getArtDirectionMaterial('terrain_meadow');
const SOIL_MAT = getArtDirectionMaterial('terrain_soil');
const BIOME_ALBEDO: readonly PcgVec3[] = [
  ROCK_MAT.albedoLinear, // rock
  SNOW_MAT.albedoLinear, // snow
  FOREST_MAT.albedoLinear, // forest
  MEADOW_MAT.albedoLinear, // grass
  SOIL_MAT.albedoLinear, // sand
  SOIL_MAT.albedoLinear, // wetland
];
const BIOME_ROUGHNESS: readonly number[] = [
  ROCK_MAT.roughness,
  SNOW_MAT.roughness,
  FOREST_MAT.roughness,
  MEADOW_MAT.roughness,
  SOIL_MAT.roughness,
  SOIL_MAT.roughness,
];

const isWetWaterCell = (water: PcgRegionTile['water'], idx: number): boolean =>
  water.oceanMask[idx]! > 0 ||
  water.lakeMask[idx]! > 0 ||
  water.riverMask[idx]! > 0 ||
  water.waterDepth[idx]! > 0;

const hasAnyWetCell = (water: PcgRegionTile['water'], count: number): boolean => {
  for (let i = 0; i < count; i += 1) {
    if (isWetWaterCell(water, i)) return true;
  }
  return false;
};

const sampleWetBilinear = (
  water: PcgRegionTile['water'],
  res: number,
  u: number,
  v: number,
): { readonly allWet: boolean; readonly level: number } => {
  const cx = Math.max(0, Math.min(res, u));
  const cz = Math.max(0, Math.min(res, v));
  const x0 = Math.min(Math.max(0, res - 1), Math.floor(cx));
  const z0 = Math.min(Math.max(0, res - 1), Math.floor(cz));
  const x1 = Math.min(res, x0 + 1);
  const z1 = Math.min(res, z0 + 1);
  const tx = cx - x0;
  const tz = cz - z0;
  const w = res + 1;
  const corners = [
    [z0 * w + x0, (1 - tx) * (1 - tz)],
    [z0 * w + x1, tx * (1 - tz)],
    [z1 * w + x0, (1 - tx) * tz],
    [z1 * w + x1, tx * tz],
  ] as const;
  let validW = 0;
  let validSum = 0;
  let allWet = true;
  for (const [idx, weight] of corners) {
    if (weight === 0) continue;
    if (!isWetWaterCell(water, idx)) {
      allWet = false;
      continue;
    }
    validW += weight;
    validSum += water.waterLevel[idx]! * weight;
  }
  return { allWet: allWet && validW > 0, level: validW > 0 ? validSum / validW : 0 };
};

const findNearestWetCell = (
  water: PcgRegionTile['water'],
  res: number,
  u: number,
  v: number,
  stepM: number,
): { readonly distM: number; readonly waterLevel: number } | null => {
  const rCells = PCG_CONTACT_RANGE_M / stepM;
  const x0 = Math.max(0, Math.floor(u - rCells));
  const x1 = Math.min(res, Math.ceil(u + rCells));
  const z0 = Math.max(0, Math.floor(v - rCells));
  const z1 = Math.min(res, Math.ceil(v + rCells));
  const stride = res + 1;
  let bestDistSq = Infinity;
  let bestLevel = -Infinity;
  for (let nz = z0; nz <= z1; nz += 1) {
    const dz = (nz - v) * stepM;
    for (let nx = x0; nx <= x1; nx += 1) {
      const nIdx = nz * stride + nx;
      if (!isWetWaterCell(water, nIdx)) continue;
      const dx = (nx - u) * stepM;
      const dSq = dx * dx + dz * dz;
      const wl = water.waterLevel[nIdx]!;
      if (dSq < bestDistSq || (dSq === bestDistSq && wl > bestLevel)) {
        bestDistSq = dSq;
        bestLevel = wl;
      }
    }
  }
  return Number.isFinite(bestDistSq)
    ? { distM: Math.sqrt(bestDistSq), waterLevel: bestLevel }
    : null;
};

const resolveTileWater = (
  tile: PcgRegionTile,
  hasAnyWater: boolean,
  res: number,
  ix: number,
  iz: number,
  u: number,
  v: number,
  height: number,
): {
  readonly hasWater: boolean;
  readonly waterLevel: number;
  readonly waterDistanceM?: number;
} => {
  if (!hasAnyWater) return { hasWater: false, waterLevel: height };
  const stride = res + 1;
  const stepM = HLOD_LEAF_SPAN_M / res;
  const idx = iz * stride + ix;
  if (isWetWaterCell(tile.water, idx) && Math.hypot((u - ix) * stepM, (v - iz) * stepM) <= 1e-6) {
    return { hasWater: true, waterLevel: tile.water.waterLevel[idx]!, waterDistanceM: 0 };
  }
  const bil = sampleWetBilinear(tile.water, res, u, v);
  if (bil.allWet) return { hasWater: true, waterLevel: bil.level, waterDistanceM: 0 };
  const nearest = findNearestWetCell(tile.water, res, u, v, stepM);
  if (!nearest) return { hasWater: false, waterLevel: height };
  return nearest.distM < PCG_CONTACT_RANGE_M
    ? { hasWater: true, waterLevel: nearest.waterLevel, waterDistanceM: nearest.distM }
    : { hasWater: false, waterLevel: height, waterDistanceM: nearest.distM };
};

const dominantBiomeId = (biomeWeights: Float32Array, idx: number): number => {
  let materialId = 3;
  let bestW = -1;
  for (let c = 0; c < 6; c += 1) {
    const w = biomeWeights[idx * 6 + c]!;
    if (w > bestW) {
      bestW = w;
      materialId = c;
    }
  }
  return materialId;
};

/**
 * Adapts one evaluated E `PcgRegionTile` into D's bounded `PcgFieldSampler`
 * in 64 m canonical leaf space so tile meshes stay watertight across borders.
 */
export const regionTileToFieldSampler = (tile: PcgRegionTile): PcgFieldSampler => {
  const res = Math.max(1, tile.tileVerts - 1);
  const hasAnyWater = hasAnyWetCell(tile.water, (res + 1) * (res + 1));
  const x0 = tile.coord.tx * HLOD_LEAF_SPAN_M;
  const z0 = tile.coord.tz * HLOD_LEAF_SPAN_M;
  return (wx: number, wz: number): PcgFieldSample => {
    const u = ((wx - x0) / HLOD_LEAF_SPAN_M) * res;
    const v = ((wz - z0) / HLOD_LEAF_SPAN_M) * res;
    const height = sampleGridBilinear(tile.parcelField.heights, res, u, v);
    const support = sampleGridBilinear(tile.heightField.heights, res, u, v);
    const minHeight = Math.min(height, support);
    const ix = Math.max(0, Math.min(res, Math.round(u)));
    const iz = Math.max(0, Math.min(res, Math.round(v)));
    const idx = iz * (res + 1) + ix;
    const water = resolveTileWater(tile, hasAnyWater, res, ix, iz, u, v, height);
    const nx = sampleGridBilinear(tile.heightField.normals, res, u, v, 3, 0);
    const ny = sampleGridBilinear(tile.heightField.normals, res, u, v, 3, 1);
    const nz = sampleGridBilinear(tile.heightField.normals, res, u, v, 3, 2);
    const nyClamped = Math.max(0.05, ny);
    const slope = clamp01(Math.sqrt(Math.max(0, 1 - nyClamped * nyClamped)));
    const moisture = clamp01(sampleGridBilinear(tile.climate.moisture, res, u, v));
    const flow = clamp01(sampleGridBilinear(tile.water.flowMag, res, u, v) * 0.25);
    const exposure = clamp01(sampleGridBilinear(tile.climate.sunExposure, res, u, v));
    const overheadShelter = clamp01(sampleGridBilinear(tile.treeShade, res, u, v));
    const sediment = clamp01(
      0.5 + sampleGridBilinear(tile.heightField.sedimentDelta, res, u, v) * 0.25,
    );
    const materialId = dominantBiomeId(tile.climate.biomeWeights, idx);
    const isRoad = (tile.occupancyField.flags[idx]! & PCG_OCCUPANCY_FLAGS.ROAD) !== 0;
    const hasOpening = (tile.occupancyField.cavePortalMask[idx]! & 1) !== 0;
    const albedo = BIOME_ALBEDO[materialId] ?? BIOME_ALBEDO[3]!;
    return {
      height,
      minHeight,
      waterLevel: water.waterLevel,
      hasWater: water.hasWater,
      ...(water.waterDistanceM !== undefined ? { waterDistanceM: water.waterDistanceM } : {}),
      ...(height > support + 1e-4 ? { supportHeight: support } : {}),
      slope,
      curvature: 0,
      moisture,
      flow,
      exposure,
      overheadShelter,
      sediment,
      materialId,
      albedo,
      normal: [nx, ny, nz],
      roughness: BIOME_ROUGHNESS[materialId] ?? MEADOW_MAT.roughness,
      ...(hasOpening ? { hasOpening: true } : {}),
      ...(isRoad ? { isRoad: true } : {}),
    };
  };
};

/** Reuses #3483 complete tile equality (hash covers mesh, water, materials and landmark proxies). */
export const compareHlodSummaries = (
  prev: PcgTileSummary | undefined,
  next: PcgTileSummary,
): boolean =>
  prev !== undefined &&
  prev.key === next.key &&
  prev.hash === next.hash &&
  prev.payloadBytes === next.payloadBytes &&
  prev.gridRes === next.gridRes;

const resolveLeafSampler = (
  samplerByLeafKey: ReadonlyMap<string, PcgFieldSampler>,
): PcgFieldSampler => {
  return (wx, wz, spanM) => {
    const tx = Math.floor(wx / HLOD_LEAF_SPAN_M);
    const tz = Math.floor(wz / HLOD_LEAF_SPAN_M);
    const exact = samplerByLeafKey.get(pcgTileKey({ level: HLOD_LEAF_SPAN_M, tx, tz }));
    if (exact) return exact(wx, wz, spanM);
    const clampedTx = Math.floor((wx - 1e-3) / HLOD_LEAF_SPAN_M);
    const clampedTz = Math.floor((wz - 1e-3) / HLOD_LEAF_SPAN_M);
    const edge =
      samplerByLeafKey.get(pcgTileKey({ level: HLOD_LEAF_SPAN_M, tx: clampedTx, tz })) ??
      samplerByLeafKey.get(pcgTileKey({ level: HLOD_LEAF_SPAN_M, tx, tz: clampedTz })) ??
      samplerByLeafKey.get(pcgTileKey({ level: HLOD_LEAF_SPAN_M, tx: clampedTx, tz: clampedTz }));
    if (edge) return edge(wx, wz, spanM);
    throw new Error(`PCG HLOD sampler missing leaf (${tx}, ${tz}) at (${wx}, ${wz})`);
  };
};

const runPyramidReduction = (
  previousSummaries: ReadonlyMap<string, PcgTileSummary>,
  allLeafCoords: readonly PcgTileCoord[],
  rebuiltLeafCoords: readonly PcgTileCoord[],
  routeSampler: PcgFieldSampler,
  fullOpts: PcgHlodOptions,
): {
  readonly summaries: ReadonlyMap<string, PcgTileSummary>;
  readonly finalTiles: Map<string, PcgHlodTile>;
  readonly peakScratchBytes: number;
  readonly maxPayloadBytes: number;
} => {
  const finalTiles = new Map<string, PcgHlodTile>();
  if (previousSummaries.size === 0 || rebuiltLeafCoords.length >= allLeafCoords.length) {
    const build = buildHlodPyramid(allLeafCoords, routeSampler, fullOpts);
    for (const [k, tile] of build.tiles) finalTiles.set(k, tile);
    return {
      summaries: build.summaries,
      finalTiles,
      peakScratchBytes: build.peakScratchBytes,
      maxPayloadBytes: build.maxPayloadBytes,
    };
  }
  let summaries: ReadonlyMap<string, PcgTileSummary> = previousSummaries;
  let peakScratchBytes = 0;
  let maxPayloadBytes = 0;
  const orderedRebuilt = [...rebuiltLeafCoords].sort((a, b) => a.tz - b.tz || a.tx - b.tx);
  for (const leaf of orderedRebuilt) {
    const build: PcgHlodBuildResult = updateHlodLeaf(summaries, leaf, routeSampler, fullOpts);
    summaries = build.summaries;
    for (const [k, tile] of build.tiles) finalTiles.set(k, tile);
    peakScratchBytes = Math.max(peakScratchBytes, build.peakScratchBytes);
    maxPayloadBytes = Math.max(maxPayloadBytes, build.maxPayloadBytes);
  }
  return { summaries, finalTiles, peakScratchBytes, maxPayloadBytes };
};

const markAncestors = (leaf: PcgTileCoord, out: Set<string>): void => {
  let parent = pcgParentCoord(leaf);
  while (parent) {
    out.add(pcgTileKey(parent));
    parent = pcgParentCoord(parent);
  }
};

const hasAncestorKey = (leaf: PcgTileCoord, targetKey: string): boolean => {
  let parent = pcgParentCoord(leaf);
  while (parent) {
    if (pcgTileKey(parent) === targetKey) return true;
    parent = pcgParentCoord(parent);
  }
  return false;
};

const compareTileKey = (a: string, b: string): number => {
  const [al, ax, az] = a.split(':').map(Number);
  const [bl, bx, bz] = b.split(':').map(Number);
  return al! - bl! || az! - bz! || ax! - bx!;
};

const pickPruneSeeds = (
  allLeafCoords: readonly PcgTileCoord[],
  rebuiltLeafCoords: readonly PcgTileCoord[],
  survivingAncestors: ReadonlySet<string>,
): readonly PcgTileCoord[] => {
  const covered = new Set<string>();
  for (const leaf of rebuiltLeafCoords) markAncestors(leaf, covered);
  const orderedAll = [...allLeafCoords].sort((a, b) => a.tz - b.tz || a.tx - b.tx);
  const seedKeys = new Set<string>();
  const seedLeaves: PcgTileCoord[] = [];
  for (const targetKey of [...survivingAncestors].sort(compareTileKey)) {
    if (covered.has(targetKey)) continue;
    const hit = orderedAll.find((leaf) => hasAncestorKey(leaf, targetKey));
    if (!hit) continue;
    const hk = pcgTileKey(hit);
    if (!seedKeys.has(hk)) {
      seedKeys.add(hk);
      seedLeaves.push(hit);
    }
    markAncestors(hit, covered);
  }
  return seedLeaves;
};

/**
 * Deletes departed leaf summaries and ancestors left with zero children, and
 * returns the minimal surviving leaves needed to re-reduce affected ancestors.
 */
export const planHlodPrune = (
  previousSummaries: ReadonlyMap<string, PcgTileSummary>,
  allLeafCoords: readonly PcgTileCoord[],
  rebuiltLeafCoords: readonly PcgTileCoord[],
): {
  readonly prunedSummaries: Map<string, PcgTileSummary>;
  readonly seedLeaves: readonly PcgTileCoord[];
} => {
  const allLeafKeys = new Set(allLeafCoords.map(pcgTileKey));
  const prunedSummaries = new Map<string, PcgTileSummary>(previousSummaries);
  let curPending = new Set<string>();
  let removed = false;
  for (const [key, summary] of previousSummaries) {
    if (summary.coord.level !== HLOD_LEAF_SPAN_M || allLeafKeys.has(key)) continue;
    prunedSummaries.delete(key);
    removed = true;
    const parent = pcgParentCoord(summary.coord);
    if (parent) curPending.add(pcgTileKey(parent));
  }
  if (!removed) return { prunedSummaries, seedLeaves: [] };
  const survivingAncestors = new Set<string>();
  while (curPending.size > 0) {
    const nextPending = new Set<string>();
    for (const key of [...curPending].sort(compareTileKey)) {
      const [lv, tx, tz] = key.split(':').map(Number);
      const coord: PcgTileCoord = { level: lv as PcgTileCoord['level'], tx: tx!, tz: tz! };
      if (pcgChildCoords(coord).some((c) => prunedSummaries.has(pcgTileKey(c)))) {
        survivingAncestors.add(key);
      } else {
        prunedSummaries.delete(key);
      }
      const parent = pcgParentCoord(coord);
      if (parent) nextPending.add(pcgTileKey(parent));
    }
    curPending = nextPending;
  }
  return {
    prunedSummaries,
    seedLeaves: pickPruneSeeds(allLeafCoords, rebuiltLeafCoords, survivingAncestors),
  };
};

/**
 * Incrementally reduces HLOD ancestors from compact leaf summaries, emitting only
 * tiles whose complete #3483 hash changed relative to `previousSummaries`.
 */
export const reduceHlodPyramid = (
  previousSummaries: ReadonlyMap<string, PcgTileSummary>,
  allLeafCoords: readonly PcgTileCoord[],
  rebuiltLeafCoords: readonly PcgTileCoord[],
  samplerByLeafKey: ReadonlyMap<string, PcgFieldSampler>,
  landmarks: readonly PcgLandmarkInput[],
  options: Omit<PcgHlodOptions, 'landmarks'>,
): {
  readonly summaries: ReadonlyMap<string, PcgTileSummary>;
  readonly changedTiles: readonly PcgHlodTile[];
  readonly reusedKeys: readonly string[];
  readonly peakScratchBytes: number;
  readonly maxPayloadBytes: number;
} => {
  if (allLeafCoords.length === 0) {
    return {
      summaries: new Map(),
      changedTiles: [],
      reusedKeys: [],
      peakScratchBytes: 0,
      maxPayloadBytes: 0,
    };
  }
  if (rebuiltLeafCoords.length === 0 && previousSummaries.size > 0) {
    return {
      summaries: previousSummaries,
      changedTiles: [],
      reusedKeys: [...previousSummaries.keys()].sort(),
      peakScratchBytes: 0,
      maxPayloadBytes: 0,
    };
  }
  const { summaries, finalTiles, peakScratchBytes, maxPayloadBytes } = runPyramidReduction(
    previousSummaries,
    allLeafCoords,
    rebuiltLeafCoords,
    resolveLeafSampler(samplerByLeafKey),
    { ...options, landmarks },
  );
  const changedTiles: PcgHlodTile[] = [];
  const reusedKeys: string[] = [];
  for (const [key, tile] of finalTiles) {
    if (compareHlodSummaries(previousSummaries.get(key), tile)) reusedKeys.push(key);
    else changedTiles.push(tile);
  }
  for (const key of summaries.keys()) {
    if (!finalTiles.has(key) && previousSummaries.has(key)) reusedKeys.push(key);
  }
  changedTiles.sort(
    (a, b) => a.coord.level - b.coord.level || a.coord.tz - b.coord.tz || a.coord.tx - b.coord.tx,
  );
  reusedKeys.sort();
  return { summaries, changedTiles, reusedKeys, peakScratchBytes, maxPayloadBytes };
};

/** Maps D's tile span (`64/256/1024/4096`) to C's sparse index level (`0/3/4/5`). */
export const hlodSpanToIndexLevel = (spanM: 64 | 256 | 1024 | 4096): 0 | 3 | 4 | 5 =>
  spanM === 64 ? 0 : spanM === 256 ? 3 : spanM === 1024 ? 4 : 5;

/** Unions a list of 3D bounding boxes into one enclosing box. */
export const unionBounds3 = (boxes: readonly PcgBounds3[]): PcgBounds3 => {
  if (boxes.length === 0) return { min: [0, 0, 0], max: [0, 0, 0] };
  let [minX, minY, minZ] = [Infinity, Infinity, Infinity];
  let [maxX, maxY, maxZ] = [-Infinity, -Infinity, -Infinity];
  for (const b of boxes) {
    if (b.min[0] < minX) minX = b.min[0];
    if (b.min[1] < minY) minY = b.min[1];
    if (b.min[2] < minZ) minZ = b.min[2];
    if (b.max[0] > maxX) maxX = b.max[0];
    if (b.max[1] > maxY) maxY = b.max[1];
    if (b.max[2] > maxZ) maxZ = b.max[2];
  }
  return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
};

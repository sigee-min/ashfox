import { clamp01 } from '@ashfox/internal-contracts';
import { fbm2d } from '../../../math/noise';
import {
  type PcgPlacement,
  type PcgPlacementRef,
} from '../../../../../library/sdk/spec/pcgPlacement';
import { pcgNormZero, pcgSha256Hex } from '../../../../../library/sdk/spec/pcgTile';
import { BIOME_WEIGHT_CHANNELS, type PcgClimateTile, evaluateClimateTile } from './climate';
import { type VegetationPlacement, measureEcologyClustering, solveTileEcology } from './ecology';
import { evaluateErosionTile } from './erosion';
import { type ArchetypeCandidate, type SkirtDescriptor, solveFoundations } from './foundations';
import { PCG_QUANT, type PcgFieldTileCoord, fieldDigestHex, quantize } from './graph';
import { evaluateMacroTile } from './macro';
import {
  PCG_OCCUPANCY_FLAGS,
  type PcgCaveEmission,
  type PcgCollisionSeam,
  type PcgHabitatSummary,
  type PcgNavPortal,
  type PcgSeamSide,
  buildNavPortalsAndSeams,
  emitTileOwnership,
} from './ownership';
import { solveParcelField } from './parcels';
import {
  type PcgRegionPlan,
  archetypeSupportDigest,
  assertSupportedRadius,
  collectOneRingIds,
  digestCanonical,
  macroFeatureSupportDigest,
} from './plan';
import { solveRouteField } from './routes';
import { type PcgWaterTile, evaluateWaterTile, resolveRiverFluxThreshold } from './water';

const UTF8 = new TextEncoder();

export interface PcgReadEvent {
  readonly kind: 'macro_pad' | 'summary' | 'route' | 'parcel' | 'cave' | 'ecology';
  readonly tx: number;
  readonly tz: number;
  readonly radius: number;
}

export interface PcgEvaluateOptions {
  readonly supportRadius?: number;
  readonly onRead?: (ev: PcgReadEvent) => void;
  readonly riverFluxThreshold?: number;
}

interface ResolvedPcgEvaluateOptions {
  readonly supportRadius: 1;
  readonly riverFluxThreshold: number;
  readonly waterDigest: string;
  readonly onRead?: (ev: PcgReadEvent) => void;
}

/** Resolves and validates semantic evaluation inputs once for both cache checks and evaluation. */
export const resolvePcgEvaluateOptions = (
  plan: PcgRegionPlan,
  options: PcgEvaluateOptions = {},
  subject = plan.worldId,
): ResolvedPcgEvaluateOptions => {
  const supportRadius = assertSupportedRadius(options.supportRadius ?? plan.supportRadius, subject);
  assertSupportedRadius(plan.tileConfig.halo, `${plan.worldId}.tileConfig.halo`);
  const riverFluxThreshold = resolveRiverFluxThreshold(options.riverFluxThreshold, subject);
  return {
    supportRadius,
    riverFluxThreshold,
    waterDigest: digestCanonical({ riverFluxThreshold: String(riverFluxThreshold) }),
    ...(options.onRead ? { onRead: options.onRead } : {}),
  };
};

export interface PcgSupportDigest {
  readonly config: string;
  readonly macroPad: string;
  readonly macroInputs: string;
  readonly summary: string;
  readonly routes: string;
  readonly parcels: string;
  readonly caves: string;
  readonly ecology: string;
  readonly archetypes: string;
  readonly water: string;
  readonly combined: string;
}

export interface PcgHeightField {
  readonly heights: Float32Array;
  readonly normals: Float32Array;
  readonly strataResistance: Float32Array;
  readonly sedimentDelta: Float32Array;
  readonly coastalRetreat: Float32Array;
  readonly deltaDeposit: Float32Array;
}

export interface PcgGradeField {
  readonly heights: Float32Array;
  readonly roadInfluence: Float32Array;
  readonly drainageY: Float32Array;
  readonly vergeDist: Float32Array;
  readonly cut: Float32Array;
  readonly fill: Float32Array;
  readonly bridgeMask: Uint8Array;
}

export interface PcgParcelField {
  readonly heights: Float32Array;
  readonly parcelInfluence: Float32Array;
  readonly parcelDist: Float32Array;
  readonly clearanceMask: Uint8Array;
}

export interface PcgOccupancyField {
  readonly flags: Uint8Array;
  readonly cavePortalMask: Uint8Array;
  readonly ownerX: number;
  readonly ownerZ: number;
}

export interface PcgRegionStats {
  readonly sampleCount: number;
  readonly stencilReads: number;
  readonly maxReadRadius: number;
  readonly scratchBytes: number;
  readonly residentBytes: number;
  readonly readCount: number;
}

export interface PcgRegionTile {
  readonly coord: PcgFieldTileCoord;
  readonly tileSize: number;
  readonly tileVerts: number;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
  readonly heightField: PcgHeightField;
  readonly gradeField: PcgGradeField;
  readonly parcelField: PcgParcelField;
  readonly occupancyField: PcgOccupancyField;
  readonly water: PcgWaterTile;
  readonly climate: PcgClimateTile;
  readonly treeShade: Float32Array;
  readonly placements: readonly PcgPlacement[];
  readonly placementRefs: readonly PcgPlacementRef[];
  readonly skirts: readonly SkirtDescriptor[];
  readonly candidates: readonly ArchetypeCandidate[];
  readonly caves: readonly PcgCaveEmission[];
  readonly portals: readonly PcgNavPortal[];
  readonly seams: Readonly<Record<PcgSeamSide, PcgCollisionSeam>>;
  readonly habitat: PcgHabitatSummary;
  readonly vegetation: readonly VegetationPlacement[];
  readonly supportDigest: PcgSupportDigest;
  readonly outputDigest: string;
  readonly stats: PcgRegionStats;
}

const buildHabitatSummary = (
  climate: PcgClimateTile,
  treeShade: Float32Array,
  vegetation: readonly VegetationPlacement[],
  bounds: {
    readonly minX: number;
    readonly maxX: number;
    readonly minZ: number;
    readonly maxZ: number;
  },
): PcgHabitatSummary => {
  const n = climate.temperature.length || 1;
  const biomeSums = new Float64Array(BIOME_WEIGHT_CHANNELS);
  let tSum = 0;
  let mSum = 0;
  let sSum = 0;
  let sunSum = 0;
  let shadeSum = 0;
  for (let i = 0; i < climate.temperature.length; i += 1) {
    tSum += climate.temperature[i]!;
    mSum += climate.moisture[i]!;
    sSum += climate.soilDepth[i]!;
    sunSum += climate.sunExposure[i]!;
    shadeSum += treeShade[i]!;
    const base = i * BIOME_WEIGHT_CHANNELS;
    for (let c = 0; c < BIOME_WEIGHT_CHANNELS; c += 1)
      biomeSums[c]! += climate.biomeWeights[base + c]!;
  }
  let dominantBiome = 0;
  for (let c = 1; c < BIOME_WEIGHT_CHANNELS; c += 1) {
    if (biomeSums[c]! > biomeSums[dominantBiome]!) dominantBiome = c;
  }
  const counts = new Map<string, number>();
  for (const v of vegetation) counts.set(v.speciesId, (counts.get(v.speciesId) ?? 0) + 1);
  const speciesCounts: Record<string, number> = {};
  for (const k of [...counts.keys()].sort()) speciesCounts[k] = counts.get(k)!;
  return {
    dominantBiome,
    meanTemp: tSum / n,
    meanMoisture: mSum / n,
    meanSoil: sSum / n,
    meanSun: sunSum / n,
    meanTreeShade: shadeSum / n,
    vegetationCount: vegetation.length,
    speciesCounts,
    clusteringR: measureEcologyClustering(vegetation, bounds).clarkEvansR,
  };
};

/**
 * Pure stateless canopy shade factor in `[0, 1]` evaluated from exact world coordinates so shared
 * boundary vertices match across neighboring tiles without recursive tile evaluation.
 */
const evalTreeShadeAt = (
  wx: number,
  wz: number,
  seed: number,
  sun: number,
  moisture: number,
  slope: number,
  vergeDist: number,
  insideClearance: boolean,
  hasSpecies: boolean,
): number => {
  if (!hasSpecies || insideClearance || vergeDist < 1.5 || slope > 0.65 || moisture < 0.2) return 0;
  const canopy = clamp01(fbm2d(wx * 0.08, wz * 0.08, seed + 997, 3) * 0.5 + 0.5);
  const density = clamp01((canopy - 0.42) * 1.9) * clamp01((moisture - 0.2) * 1.5);
  return quantize(clamp01(density * (0.35 + 0.65 * sun)), PCG_QUANT.weight);
};

const isWetCell = (water: PcgWaterTile, i: number): boolean =>
  water.oceanMask[i]! !== 0 || water.lakeMask[i]! !== 0 || water.riverMask[i]! > 0.25;

const inCavePortal = (
  nearCaves: readonly PcgRegionPlan['caves'][number][],
  wx: number,
  wz: number,
): boolean =>
  nearCaves.some((cv) => {
    const dEnt = Math.hypot(wx - cv.entrance[0], wz - cv.entrance[2]);
    const dExit = cv.exit ? Math.hypot(wx - cv.exit[0], wz - cv.exit[2]) : Infinity;
    return dEnt <= cv.radius + 1e-4 || dExit <= cv.radius + 1e-4;
  });

const computeOccupancyBits = (
  wet: boolean,
  roadInfluence: number,
  onBridge: boolean,
  parcelInfluence: number,
  insideClearance: boolean,
  cavePortal: boolean,
): number => {
  let occ = 0;
  if (wet) occ |= PCG_OCCUPANCY_FLAGS.WATER;
  if (roadInfluence >= 0.5) occ |= PCG_OCCUPANCY_FLAGS.ROAD;
  if (onBridge) occ |= PCG_OCCUPANCY_FLAGS.BRIDGE;
  if (parcelInfluence >= 0.99) occ |= PCG_OCCUPANCY_FLAGS.PARCEL;
  if (insideClearance) occ |= PCG_OCCUPANCY_FLAGS.CLEARANCE;
  if (cavePortal) occ |= PCG_OCCUPANCY_FLAGS.CAVE_PORTAL;
  return occ;
};

const markVegetationOccupancy = (
  veg: readonly VegetationPlacement[],
  flags: Uint8Array,
  cellSize: number,
  originX: number,
  originZ: number,
  tileVerts: number,
): void => {
  for (const v of veg) {
    const lx = Math.floor(v.position[0] / cellSize - originX);
    const lz = Math.floor(v.position[2] / cellSize - originZ);
    if (lx < 0 || lx >= tileVerts || lz < 0 || lz >= tileVerts) continue;
    const idx = lz * tileVerts + lx;
    if ((flags[idx]! & PCG_OCCUPANCY_FLAGS.WATER) === 0) {
      flags[idx]! |= PCG_OCCUPANCY_FLAGS.VEGETATION;
    }
  }
};

const finiteOrMax = (v: number): number => (Number.isFinite(v) ? v : 9999);

const sampleSurfaceAt = (
  plan: PcgRegionPlan,
  coord: PcgFieldTileCoord,
  coreCount: number,
  tileVerts: number,
  heights: Float32Array,
  normals: Float32Array,
  water: PcgWaterTile,
  climate: PcgClimateTile,
  nearCaves: readonly (typeof plan.caves)[number][],
  veg: readonly VegetationPlacement[],
) => {
  const { cellSize, tileCells, seed } = plan.tileConfig;
  const originX = coord.tx * tileCells;
  const originZ = coord.tz * tileCells;
  const gHeights = new Float32Array(coreCount);
  const roadInf = new Float32Array(coreCount);
  const drainageY = new Float32Array(coreCount);
  const vergeDist = new Float32Array(coreCount);
  const cut = new Float32Array(coreCount);
  const fill = new Float32Array(coreCount);
  const bridgeMask = new Uint8Array(coreCount);
  const pHeights = new Float32Array(coreCount);
  const parcelInf = new Float32Array(coreCount);
  const parcelDist = new Float32Array(coreCount);
  const clearanceMask = new Uint8Array(coreCount);
  const flags = new Uint8Array(coreCount);
  const cavePortalMask = new Uint8Array(coreCount);
  const treeShade = new Float32Array(coreCount);
  const hasSpecies = plan.species.length > 0;
  let minY = Infinity;
  let maxY = -Infinity;

  for (let cz = 0; cz < tileVerts; cz += 1) {
    const wz = (originZ + cz) * cellSize;
    for (let cx = 0; cx < tileVerts; cx += 1) {
      const wx = (originX + cx) * cellSize;
      const i = cz * tileVerts + cx;
      const ps = plan.parcelField.sample(wx, wz);
      const baseH = heights[i]!;
      const roadY = quantize(
        ps.onBridge ? baseH : baseH + (ps.roadY - ps.rawElevation) * ps.roadInfluence,
        PCG_QUANT.height,
      );
      const parcelY = quantize(
        roadY + (ps.elevation - ps.roadY) * ps.parcelInfluence,
        PCG_QUANT.height,
      );
      gHeights[i] = roadY;
      roadInf[i] = quantize(ps.roadInfluence, PCG_QUANT.weight);
      drainageY[i] = quantize(ps.drainageY, PCG_QUANT.height);
      vergeDist[i] = quantize(finiteOrMax(ps.vergeDist), PCG_QUANT.height);
      cut[i] = quantize(ps.cut, PCG_QUANT.height);
      fill[i] = quantize(ps.fill, PCG_QUANT.height);
      bridgeMask[i] = ps.onBridge ? 1 : 0;
      pHeights[i] = parcelY;
      parcelInf[i] = quantize(ps.parcelInfluence, PCG_QUANT.weight);
      parcelDist[i] = quantize(finiteOrMax(ps.parcelDist), PCG_QUANT.height);
      clearanceMask[i] = ps.insideParcelClearance ? 1 : 0;
      const caveHit = inCavePortal(nearCaves, wx, wz);
      if (caveHit) cavePortalMask[i] = 1;
      flags[i] = computeOccupancyBits(
        isWetCell(water, i),
        ps.roadInfluence,
        ps.onBridge,
        ps.parcelInfluence,
        ps.insideParcelClearance,
        caveHit,
      );
      const ny = Math.max(0.01, normals[i * 3 + 1]!);
      const slope = Math.sqrt(Math.max(0, 1 - ny * ny)) / ny;
      treeShade[i] = evalTreeShadeAt(
        wx,
        wz,
        seed,
        climate.sunExposure[i]!,
        climate.moisture[i]!,
        slope,
        ps.vergeDist,
        ps.insideParcelClearance,
        hasSpecies,
      );
      minY = Math.min(minY, baseH, parcelY, water.waterLevel[i]!);
      maxY = Math.max(maxY, baseH, parcelY, water.waterLevel[i]!);
    }
  }
  markVegetationOccupancy(veg, flags, cellSize, originX, originZ, tileVerts);
  return {
    gradeField: {
      heights: gHeights,
      roadInfluence: roadInf,
      drainageY,
      vergeDist,
      cut,
      fill,
      bridgeMask,
    },
    parcelField: {
      heights: pHeights,
      parcelInfluence: parcelInf,
      parcelDist,
      clearanceMask,
    },
    occupancyField: {
      flags,
      cavePortalMask,
      ownerX: pcgNormZero(coord.tx),
      ownerZ: pcgNormZero(coord.tz),
    },
    treeShade,
    minY: pcgNormZero(Number.isFinite(minY) ? minY : 0),
    maxY: pcgNormZero(Number.isFinite(maxY) ? maxY : 0),
  };
};

const digestIdEntries = (ids: readonly string[], digests: ReadonlyMap<string, string>): string =>
  digestCanonical(ids.map((id) => [id, digests.get(id) ?? '']));

/** Computes the one-ring support digests shared by tile evaluation and cache validation. */
export const computeOneRingSupportDigests = (
  plan: PcgRegionPlan,
  ids: ReturnType<typeof collectOneRingIds>,
): Pick<PcgSupportDigest, 'routes' | 'parcels' | 'caves' | 'archetypes'> => ({
  routes: digestIdEntries(ids.routeIds, plan.inputDigests.routes),
  parcels: digestIdEntries(ids.parcelIds, plan.inputDigests.parcels),
  caves: digestIdEntries(ids.caveIds, plan.inputDigests.caves),
  archetypes: archetypeSupportDigest(plan, ids.parcelIds.length),
});

/** Combines individual support digests into the canonical per-tile combined provenance hash. */
export const combineSupportDigest = (
  coord: PcgFieldTileCoord,
  config: string,
  macroPad: string,
  summary: string,
  oneRing: Pick<PcgSupportDigest, 'routes' | 'parcels' | 'caves' | 'archetypes'>,
  ecology: string,
  water: string,
): string =>
  pcgSha256Hex(
    UTF8.encode(
      [
        coord.tx,
        coord.tz,
        config,
        macroPad,
        summary,
        oneRing.routes,
        oneRing.parcels,
        oneRing.caves,
        ecology,
        oneRing.archetypes,
        water,
      ].join('|'),
    ),
  );

const computeTileDigests = (
  plan: PcgRegionPlan,
  coord: PcgFieldTileCoord,
  ids: ReturnType<typeof collectOneRingIds>,
  macroDigest: string,
  erosionHeights: Float32Array,
  gradeHeights: Float32Array,
  parcelHeights: Float32Array,
  occFlags: Uint8Array,
  treeShade: Float32Array,
  waterDigest: string,
  climateDigest: string,
  placements: readonly PcgPlacement[],
  placementRefs: readonly PcgPlacementRef[],
  caves: readonly PcgCaveEmission[],
  portals: readonly PcgNavPortal[],
  seams: Readonly<Record<PcgSeamSide, PcgCollisionSeam>>,
  vegetation: readonly VegetationPlacement[],
  waterInputDigest: string,
): { readonly supportDigest: PcgSupportDigest; readonly outputDigest: string } => {
  const oneRing = computeOneRingSupportDigests(plan, ids);
  const supportDigest: PcgSupportDigest = {
    config: plan.inputDigests.config,
    macroPad: macroDigest,
    macroInputs: macroFeatureSupportDigest(plan, coord),
    summary: plan.inputDigests.macroSummary,
    routes: oneRing.routes,
    parcels: oneRing.parcels,
    caves: oneRing.caves,
    ecology: plan.inputDigests.species,
    archetypes: oneRing.archetypes,
    water: waterInputDigest,
    combined: combineSupportDigest(
      coord,
      plan.inputDigests.config,
      macroDigest,
      plan.inputDigests.macroSummary,
      oneRing,
      plan.inputDigests.species,
      waterInputDigest,
    ),
  };
  const outputDigest = pcgSha256Hex(
    UTF8.encode(
      [
        coord.tx,
        coord.tz,
        fieldDigestHex(erosionHeights),
        fieldDigestHex(gradeHeights),
        fieldDigestHex(parcelHeights),
        fieldDigestHex(occFlags),
        fieldDigestHex(treeShade),
        waterDigest,
        climateDigest,
        digestCanonical(placements),
        digestCanonical(placementRefs),
        digestCanonical(caves),
        digestCanonical(portals),
        digestCanonical([
          seams.north.digest,
          seams.south.digest,
          seams.east.digest,
          seams.west.digest,
        ]),
        digestCanonical(vegetation),
      ].join('|'),
    ),
  );
  return { supportDigest, outputDigest };
};

const tileResidentBytes = (
  coreCount: number,
  placementCount: number,
  vegCount: number,
  seamLen: number,
): number =>
  coreCount * (Float32Array.BYTES_PER_ELEMENT * 26 + Uint8Array.BYTES_PER_ELEMENT * 6) +
  seamLen * 4 * (Float32Array.BYTES_PER_ELEMENT * 2 + 1) +
  placementCount * 256 +
  vegCount * 96;

/**
 * Evaluates exactly one signed tile `(tx, tz)` from the immutable `PcgRegionPlan` using A's field
 * stages, B's route/parcel/foundation/ecology solvers and C's ownership/placement contract under a
 * strict one-ring budget with zero recursive neighbor tile compilation.
 */
/** Evaluates one tile using already resolved and validated semantic options. */
export const evaluatePcgTileResolved = (
  plan: PcgRegionPlan,
  coord: PcgFieldTileCoord,
  resolved: ResolvedPcgEvaluateOptions,
): PcgRegionTile => {
  const { supportRadius, riverFluxThreshold, waterDigest, onRead: record } = resolved;
  let readCount = 0;
  const emit = (kind: PcgReadEvent['kind'], radius: number): void => {
    readCount += 1;
    record?.({ kind, tx: coord.tx, tz: coord.tz, radius });
  };

  // Phase A: bounded macro pad (halo=1), erosion, water, climate.
  emit('macro_pad', supportRadius);
  const macroTile = evaluateMacroTile(plan.macroSpec, coord, plan.tileConfig, supportRadius);
  emit('summary', 0);
  const erosion = evaluateErosionTile(macroTile, plan.macroSummary, plan.tileConfig);
  const water = evaluateWaterTile(erosion, plan.macroSummary, plan.tileConfig, riverFluxThreshold);
  const climate = evaluateClimateTile(erosion, water, plan.macroSummary, plan.tileConfig);

  // Bounded 1-ring lookup of intents from the sparse spatial partition (no world scan).
  const ids = collectOneRingIds(plan.spatialPartition, coord);
  for (let i = 0; i < ids.routeIds.length; i += 1) emit('route', supportRadius);
  for (let i = 0; i < ids.parcelIds.length; i += 1) emit('parcel', supportRadius);
  for (let i = 0; i < ids.caveIds.length; i += 1) emit('cave', supportRadius);

  const nearParcels = ids.parcelIds.map((id) => plan.parcelsById.get(id)!).filter(Boolean);
  const nearBridges = ids.bridgeIds.map((id) => plan.bridgesById.get(id)!).filter(Boolean);
  const nearCaves = ids.caveIds.map((id) => plan.cavesById.get(id)!).filter(Boolean);

  // Local foundation solve scoped exclusively to 1-ring parcels & bridges.
  const localRouteField = solveRouteField(plan.routeField.base, [], { tileSize: plan.tileSize });
  const localRoutesWithBridges = {
    ...localRouteField,
    corridors: ids.routeIds.map((id) => plan.routesById.get(id)!).filter(Boolean),
    macroCorridors: [],
    bridges: nearBridges,
    sample: plan.routeField.sample,
    nearestStation: plan.routeField.nearestStation,
    vergeDistance: plan.routeField.vergeDistance,
  };
  const localParcelField = {
    ...solveParcelField(localRoutesWithBridges, []),
    parcels: nearParcels,
    macroParcels: [],
    sample: plan.parcelField.sample,
    distanceToNearestParcel: plan.parcelField.distanceToNearestParcel,
  };
  const foundations = solveFoundations(localParcelField, plan.archetypes);

  // Phase B: ecology strictly bounded to tile + 1-ring halo.
  emit('ecology', supportRadius);
  const vegetation = solveTileEcology(plan.parcelField, plan.species, {
    tx: coord.tx,
    tz: coord.tz,
    tileSize: plan.tileSize,
  });

  const { tileVerts, coreCount } = macroTile.layout;
  const surface = sampleSurfaceAt(
    plan,
    coord,
    coreCount,
    tileVerts,
    erosion.heights,
    erosion.normals,
    water,
    climate,
    nearCaves,
    vegetation,
  );

  // Phase C emissions: ownership, C placements/refs, skirts, caves, nav portals & seam profiles.
  const own = emitTileOwnership(
    coord,
    plan.tileSize,
    plan.tileConfig.seed,
    nearParcels,
    nearBridges,
    nearCaves,
    foundations,
  );
  const { portals, seams } = buildNavPortalsAndSeams(
    coord,
    plan.tileConfig,
    surface.parcelField.heights,
    water.waterLevel,
    surface.occupancyField.flags,
    own.caves,
  );

  const minX = pcgNormZero(coord.tx * plan.tileSize);
  const minZ = pcgNormZero(coord.tz * plan.tileSize);
  const bounds = { minX, maxX: minX + plan.tileSize, minZ, maxZ: minZ + plan.tileSize };
  const habitat = buildHabitatSummary(climate, surface.treeShade, vegetation, bounds);

  const { supportDigest, outputDigest } = computeTileDigests(
    plan,
    coord,
    ids,
    macroTile.digest,
    erosion.heights,
    surface.gradeField.heights,
    surface.parcelField.heights,
    surface.occupancyField.flags,
    surface.treeShade,
    water.digest,
    climate.digest,
    own.placements,
    own.placementRefs,
    own.caves,
    portals,
    seams,
    vegetation,
    waterDigest,
  );

  return {
    coord: { tx: pcgNormZero(coord.tx), tz: pcgNormZero(coord.tz) },
    tileSize: plan.tileSize,
    tileVerts,
    boundsMin: [minX, surface.minY, minZ],
    boundsMax: [minX + plan.tileSize, surface.maxY, minZ + plan.tileSize],
    heightField: {
      heights: erosion.heights,
      normals: erosion.normals,
      strataResistance: erosion.strataResistance,
      sedimentDelta: erosion.sedimentDelta,
      coastalRetreat: erosion.coastalRetreat,
      deltaDeposit: erosion.deltaDeposit,
    },
    gradeField: surface.gradeField,
    parcelField: surface.parcelField,
    occupancyField: surface.occupancyField,
    water,
    climate,
    treeShade: surface.treeShade,
    placements: own.placements,
    placementRefs: own.placementRefs,
    skirts: own.skirts,
    candidates: own.candidates,
    caves: own.caves,
    portals,
    seams,
    habitat,
    vegetation,
    supportDigest,
    outputDigest,
    stats: {
      sampleCount: coreCount,
      stencilReads: erosion.stats.stencilReads,
      maxReadRadius: Math.max(erosion.stats.maxReadRadius, supportRadius),
      scratchBytes: erosion.stats.scratchBytes,
      residentBytes: tileResidentBytes(
        coreCount,
        own.placements.length,
        vegetation.length,
        tileVerts,
      ),
      readCount,
    },
  };
};

/**
 * Evaluates exactly one signed tile `(tx, tz)` from the immutable `PcgRegionPlan` using A's field
 * stages, B's route/parcel/foundation/ecology solvers and C's ownership/placement contract under a
 * strict one-ring budget with zero recursive neighbor tile compilation.
 */
export const evaluatePcgTile = (
  plan: PcgRegionPlan,
  coord: PcgFieldTileCoord,
  options: PcgEvaluateOptions = {},
): PcgRegionTile => {
  const resolved = resolvePcgEvaluateOptions(
    plan,
    options,
    `${plan.worldId}:${coord.tx},${coord.tz}`,
  );
  return evaluatePcgTileResolved(plan, coord, resolved);
};

/** Evaluates a set of signed tiles in canonical `(tz, tx)` order independent of input order. */
export const evaluatePcgRegion = (
  plan: PcgRegionPlan,
  coords: readonly PcgFieldTileCoord[],
  options: PcgEvaluateOptions = {},
): readonly PcgRegionTile[] => {
  const resolved = resolvePcgEvaluateOptions(plan, options, plan.worldId);
  const seen = new Map<string, PcgFieldTileCoord>();
  for (const c of coords) {
    seen.set(`${pcgNormZero(c.tx)},${pcgNormZero(c.tz)}`, {
      tx: pcgNormZero(c.tx),
      tz: pcgNormZero(c.tz),
    });
  }
  const ordered = [...seen.values()].sort((a, b) => a.tz - b.tz || a.tx - b.tx);
  return ordered.map((c) => evaluatePcgTileResolved(plan, c, resolved));
};

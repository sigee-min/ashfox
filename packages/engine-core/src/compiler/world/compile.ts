import { WORLD_CLIMATES, type WorldSourceUnit } from '../../project/world/contract';
import {
  DEFAULT_ASHFOX_SETTINGS,
  resolveSettings,
  type AshfoxSettingsOverride,
} from '../../settings';
import { compileBiomesAndSplatmap, quantizeVoxelHeights } from './biome';
import { compileCaves, detectWaterfalls } from './carve';
import type { WorldCompiledSettlement, WorldProduct, WorldStructureCatalog } from './contract';
import { compileWorldZones } from './encounters';
import { applyProtectedCragFracture } from './cragFracture';
import { applyTerrainErosion, computeHorizonSkylight } from './erosion';
import { alignRoadsToBridgeDecks } from './bridgeDeck';
import { detectRoadCrossings } from './crossings';
import { compileHydrology } from './hydrology';
import { buildWorldLandUseMask } from './landUse';
import { compileLandmarks } from './landmark';
import { compileRoadNetwork, flattenSettlements } from './layout';
import { generateWorldScatter } from './scatter';
import { generateMacroTerrain } from './macro';
import { compileNavGraph } from './navGraph';
import { measureRoadTerrainSlope } from './noise';
import { compileExplicitBridges, compileExplicitPois } from './poi';
import {
  compilePlannedVillages,
  compileVillagePlinths,
  finalizeDeclarativeVillages,
  reseatVillageProps,
  type VillageTerrainEnv,
} from './village';
import { compileLivingWorldState } from './worldState';

const buildHeightfield = (
  source: WorldSourceUnit,
  macro: ReturnType<typeof generateMacroTerrain>,
  roadMask: Float32Array,
  roadSurface: Uint8Array,
  hydro: ReturnType<typeof compileHydrology>,
  bio: ReturnType<typeof compileBiomesAndSplatmap>,
  cavePortalMask: Uint8Array,
  skylight: Float32Array,
) => ({
  size: source.terrain.size,
  chunkSize: source.terrain.chunkSize,
  chunksPerAxis: Math.round(source.terrain.size / source.terrain.chunkSize),
  chunkQuads: source.terrain.chunkQuads,
  gridSize: macro.gridSize,
  cellSize: macro.cellSize,
  seaLevel: source.terrain.seaLevel,
  oceanFloor: source.terrain.oceanFloor,
  heightMin: bio.heightMin,
  heightMax: bio.heightMax,
  heights: macro.heights,
  normals: bio.normals,
  temperature: macro.temperature,
  moisture: macro.moisture,
  climates: macro.climates,
  biomes: bio.biomes,
  splatmap: bio.splatmap,
  roadMask,
  roadSurface,
  riverMask: hydro.riverMask,
  waterLevel: hydro.waterLevel,
  cavePortalMask,
  skylight,
});

const refreshRoadSlopes = (
  roads: ReturnType<typeof compileRoadNetwork>['roads'],
  heights: Float32Array,
  riverMask: Float32Array,
  gridSize: number,
  size: number,
) =>
  roads.map((road) => ({
    ...road,
    actualMaxSlope:
      road.routeKind === 'ferry'
        ? 0
        : measureRoadTerrainSlope(
            road.points,
            road.maxSlopeLimit,
            heights,
            riverMask,
            gridSize,
            size,
          ),
  }));

const finalizeVillageColumns = (
  settlements: readonly WorldCompiledSettlement[],
  heights: Float32Array,
  gridSize: number,
  size: number,
  chunkSize: number,
): readonly WorldCompiledSettlement[] => {
  const reseated = reseatVillageProps(settlements, heights, gridSize, size, chunkSize);
  return reseated.map((s) =>
    s.village
      ? {
          ...s,
          village: {
            ...s.village,
            plinths: compileVillagePlinths(s.placements, heights, gridSize, size, chunkSize),
          },
        }
      : s,
  );
};

const compileRoadFeatures = (
  source: WorldSourceUnit,
  heights: Float32Array,
  gridSize: number,
  size: number,
  cellSize: number,
  hydro: ReturnType<typeof compileHydrology>,
  rawRoads: ReturnType<typeof compileRoadNetwork>['roads'],
) => {
  const graded = refreshRoadSlopes(rawRoads, heights, hydro.riverMask, gridSize, size);
  const waterfalls = detectWaterfalls(hydro.rivers);
  const bridges = compileExplicitBridges(source, heights, graded, gridSize);
  const roads = alignRoadsToBridgeDecks(graded, bridges);
  const crossings = detectRoadCrossings(roads, bridges, {
    heights,
    waterLevel: hydro.waterLevel,
    riverMask: hydro.riverMask,
    seaLevel: source.terrain.seaLevel,
    gridSize,
    size,
    cellSize,
    rivers: hydro.rivers,
    lakes: hydro.lakes,
  });
  return { waterfalls, bridges, roads, crossings };
};

const compileWorldFeatures = (
  source: WorldSourceUnit,
  heights: Float32Array,
  gridSize: number,
  size: number,
  cellSize: number,
  hydro: ReturnType<typeof compileHydrology>,
  layout: {
    readonly settlements: readonly WorldCompiledSettlement[];
    readonly roads: ReturnType<typeof compileRoadNetwork>['roads'];
    readonly lockedPads: Uint8Array;
    readonly roadMask: Float32Array;
  },
) => {
  const { caves, cavePortalMask } = compileCaves(source, heights, gridSize, size, cellSize);
  applyProtectedCragFracture(
    heights,
    gridSize,
    cellSize,
    source.terrain.seed,
    source.terrain.seaLevel,
    source.zones ?? [],
    hydro,
    layout,
  );
  quantizeVoxelHeights(heights);
  const settlements = finalizeVillageColumns(
    layout.settlements,
    heights,
    gridSize,
    size,
    source.terrain.chunkSize,
  );
  const skylight = computeHorizonSkylight(heights, gridSize, cellSize);
  const roadFeat = compileRoadFeatures(
    source,
    heights,
    gridSize,
    size,
    cellSize,
    hydro,
    layout.roads,
  );
  const pois = compileExplicitPois(source, heights, gridSize);
  const landmarks = compileLandmarks(source, heights, gridSize, size);
  return {
    settlements,
    caves,
    cavePortalMask,
    skylight,
    ...roadFeat,
    pois,
    landmarks,
  };
};

const compileBiomesAndScatter = (
  source: WorldSourceUnit,
  macro: ReturnType<typeof generateMacroTerrain>,
  hydro: ReturnType<typeof compileHydrology>,
  sediment: Float32Array,
  settlements: readonly WorldCompiledSettlement[],
  roads: ReturnType<typeof compileRoadNetwork>['roads'],
  roadMask: Float32Array,
) => {
  const bio = compileBiomesAndSplatmap(
    macro.heights,
    macro.temperature,
    macro.moisture,
    macro.climates,
    hydro.riverMask,
    macro.erosionField,
    sediment,
    macro.gridSize,
    macro.cellSize,
    source.terrain.seaLevel,
  );
  const landUse = buildWorldLandUseMask({
    gridSize: macro.gridSize,
    size: source.terrain.size,
    cellSize: macro.cellSize,
    heights: macro.heights,
    seaLevel: source.terrain.seaLevel,
    riverMask: hydro.riverMask,
    waterLevel: hydro.waterLevel,
    roadMask,
    settlements,
  });
  const scatters = generateWorldScatter(
    source,
    settlements,
    roads,
    macro.heights,
    bio.normals,
    bio.biomes,
    macro.climates,
    hydro.riverMask,
    hydro.waterLevel,
    macro.gridSize,
    landUse,
  );
  return { bio, landUse, scatters };
};

const compileWorldPlayLayer = (
  source: WorldSourceUnit,
  macro: ReturnType<typeof generateMacroTerrain>,
  roadMask: Float32Array,
  roadSurface: Uint8Array,
  hydro: ReturnType<typeof compileHydrology>,
  bio: ReturnType<typeof compileBiomesAndSplatmap>,
  feat: ReturnType<typeof compileWorldFeatures>,
  settlements: readonly WorldCompiledSettlement[],
) => {
  const heightfield = buildHeightfield(
    source,
    macro,
    roadMask,
    roadSurface,
    hydro,
    bio,
    feat.cavePortalMask,
    feat.skylight,
  );
  const zones = compileWorldZones(
    source,
    macro.heights,
    bio.normals,
    hydro.waterLevel,
    settlements,
    macro.gridSize,
  );
  const navGraph = compileNavGraph(
    heightfield,
    settlements,
    feat.roads,
    feat.bridges,
    feat.caves,
    feat.landmarks,
    zones,
  );
  return { heightfield, zones, navGraph };
};

const compileSettlementAndRoadPass = (
  source: WorldSourceUnit,
  macro: ReturnType<typeof generateMacroTerrain>,
  hydro: ReturnType<typeof compileHydrology>,
  legacy: ReturnType<typeof flattenSettlements>,
  inputs: WorldCompileInputs,
) => {
  const { gridSize, cellSize, heights } = macro;
  const roadMask = new Float32Array(gridSize * gridSize);
  const roadSurface = new Uint8Array(gridSize * gridSize);
  const env: VillageTerrainEnv = {
    heights,
    baseHeights: Float32Array.from(heights),
    riverMask: hydro.riverMask,
    waterLevel: hydro.waterLevel,
    lockedPads: legacy.lockedPads,
    roadMask,
    roadSurface,
    gridSize,
    size: source.terrain.size,
    cellSize,
    seaLevel: source.terrain.seaLevel,
  };
  const defaultDressing = inputs.settings
    ? resolveSettings(inputs.settings).world.village.dressing
    : DEFAULT_ASHFOX_SETTINGS.world.village.dressing;
  const villages = compilePlannedVillages(
    source,
    legacy.settlements,
    env,
    inputs.structures,
    defaultDressing,
    inputs.file,
  );
  const roadNet = compileRoadNetwork(
    source,
    villages.settlements,
    legacy.lockedPads,
    heights,
    roadMask,
    roadSurface,
    hydro,
    gridSize,
    cellSize,
    inputs.file,
  );
  const settlements = finalizeDeclarativeVillages(
    villages.settlements,
    villages.planned,
    env,
    roadNet.roads,
  );
  return { settlements, roadMask, roadSurface, roadNet };
};

const compileTerrainLayout = (
  source: WorldSourceUnit,
  macro: ReturnType<typeof generateMacroTerrain>,
  sediment: Float32Array,
  inputs: WorldCompileInputs,
  highRelief: boolean,
) => {
  const { gridSize, cellSize, heights, moisture } = macro;
  const { size, seaLevel, hydrology, edge } = source.terrain;
  const legacy = flattenSettlements(source, heights, gridSize, inputs.structures, inputs.file);
  const hydro = compileHydrology(
    heights,
    moisture,
    gridSize,
    size,
    cellSize,
    seaLevel,
    hydrology,
    edge,
    legacy.lockedPads,
    highRelief,
  );
  const pass = compileSettlementAndRoadPass(source, macro, hydro, legacy, inputs);
  const feat = compileWorldFeatures(source, heights, gridSize, size, cellSize, hydro, {
    settlements: pass.settlements,
    ...pass.roadNet,
    lockedPads: legacy.lockedPads,
    roadMask: pass.roadMask,
  });
  const bioScatter = compileBiomesAndScatter(
    source,
    macro,
    hydro,
    sediment,
    feat.settlements,
    feat.roads,
    pass.roadMask,
  );
  return {
    settlements: feat.settlements,
    hydro,
    roadMask: pass.roadMask,
    roadSurface: pass.roadSurface,
    feat,
    ...bioScatter,
  };
};

/** What a world compiles against besides its own source. */
interface WorldCompileInputs {
  /** Structures resolved from the world's `import` statements, keyed by alias. */
  readonly structures: WorldStructureCatalog;
  /** Source path, for diagnostics. */
  readonly file: string;
  /** Optional settings override (e.g., `world.village.dressing` default). */
  readonly settings?: AshfoxSettingsOverride;
}

/** Compiles a parsed `WorldSourceUnit` into a deterministic 1m-quantized voxel `WorldProduct`. */
export const compileWorld = (
  source: WorldSourceUnit,
  inputs: WorldCompileInputs = { structures: new Map(), file: `${source.id}.ashfox` },
): WorldProduct => {
  const highRelief = source.regions.some((r) => r.elevation >= 76);
  const macro = generateMacroTerrain(source);
  const sediment = applyTerrainErosion(
    macro.heights,
    macro.gridSize,
    macro.cellSize,
    source.terrain.erosion,
    source.terrain.seed,
    highRelief,
  );
  const compiled = compileTerrainLayout(source, macro, sediment, inputs, highRelief);
  const play = compileWorldPlayLayer(
    source,
    macro,
    compiled.roadMask,
    compiled.roadSurface,
    compiled.hydro,
    compiled.bio,
    compiled.feat,
    compiled.settlements,
  );
  return {
    kind: 'world',
    id: source.id,
    source,
    heightfield: play.heightfield,
    landUse: compiled.landUse,
    lakes: compiled.hydro.lakes,
    rivers: compiled.hydro.rivers,
    waterfalls: compiled.feat.waterfalls,
    crossings: compiled.feat.crossings,
    bridges: compiled.feat.bridges,
    caves: compiled.feat.caves,
    pois: compiled.feat.pois,
    landmarks: compiled.feat.landmarks,
    settlements: compiled.settlements,
    roads: compiled.feat.roads,
    scatters: compiled.scatters,
    zones: play.zones,
    worldState: compileLivingWorldState(
      source,
      macro.climates,
      compiled.settlements,
      compiled.feat.pois,
      compiled.feat.landmarks,
    ),
    navGraph: play.navGraph,
    climateOrder: WORLD_CLIMATES,
  };
};

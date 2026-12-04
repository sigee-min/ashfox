import { WORLD_CLIMATES, type WorldSourceUnit } from '../../project/world/contract';
import { compileBiomesAndSplatmap, quantizeVoxelHeights } from './biome';
import { compileCaves, detectWaterfalls } from './carve';
import type { WorldProduct, WorldStructureCatalog } from './contract';
import { compileWorldZones } from './encounters';
import { applyTerrainErosion, computeHorizonSkylight } from './erosion';
import { alignRoadsToBridgeDecks } from './bridgeDeck';
import { detectRoadCrossings } from './crossings';
import { compileHydrology } from './hydrology';
import { compileLandmarks } from './landmark';
import { compileRoadNetwork, flattenSettlements } from './layout';
import { generateWorldScatter } from './scatter';
import { generateMacroTerrain } from './macro';
import { compileNavGraph } from './navGraph';
import { measureRoadTerrainSlope } from './noise';
import { compileExplicitBridges, compileExplicitPois } from './poi';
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

const compileWorldFeatures = (
  source: WorldSourceUnit,
  heights: Float32Array,
  gridSize: number,
  size: number,
  cellSize: number,
  hydro: ReturnType<typeof compileHydrology>,
  layout: ReturnType<typeof flattenSettlements> & ReturnType<typeof compileRoadNetwork>,
) => {
  const { caves, cavePortalMask } = compileCaves(source, heights, gridSize, size, cellSize);
  quantizeVoxelHeights(heights);
  const skylight = computeHorizonSkylight(heights, gridSize, cellSize);
  const graded = refreshRoadSlopes(layout.roads, heights, hydro.riverMask, gridSize, size);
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
  const pois = compileExplicitPois(source, heights, gridSize);
  const landmarks = compileLandmarks(source, heights, gridSize, size);
  return {
    roads,
    caves,
    cavePortalMask,
    skylight,
    waterfalls,
    bridges,
    crossings,
    pois,
    landmarks,
  };
};

const compileBiomesAndScatter = (
  source: WorldSourceUnit,
  macro: ReturnType<typeof generateMacroTerrain>,
  hydro: ReturnType<typeof compileHydrology>,
  sediment: Float32Array,
  settlements: ReturnType<typeof flattenSettlements>['settlements'],
  roads: ReturnType<typeof compileRoadNetwork>['roads'],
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
  );
  return { bio, scatters };
};

const compileWorldPlayLayer = (
  source: WorldSourceUnit,
  macro: ReturnType<typeof generateMacroTerrain>,
  roadMask: Float32Array,
  roadSurface: Uint8Array,
  hydro: ReturnType<typeof compileHydrology>,
  bio: ReturnType<typeof compileBiomesAndSplatmap>,
  feat: ReturnType<typeof compileWorldFeatures>,
  layout: ReturnType<typeof flattenSettlements>,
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
    layout.settlements,
    macro.gridSize,
  );
  const navGraph = compileNavGraph(
    heightfield,
    layout.settlements,
    feat.roads,
    feat.bridges,
    feat.caves,
    feat.landmarks,
    zones,
  );
  return { heightfield, zones, navGraph };
};

const compileTerrainLayout = (
  source: WorldSourceUnit,
  macro: ReturnType<typeof generateMacroTerrain>,
  sediment: Float32Array,
  inputs: WorldCompileInputs,
) => {
  const { gridSize, cellSize, heights, moisture } = macro;
  const { size, seaLevel, hydrology, edge } = source.terrain;
  const { settlements, lockedPads } = flattenSettlements(
    source,
    heights,
    gridSize,
    inputs.structures,
    inputs.file,
  );
  const hydro = compileHydrology(
    heights,
    moisture,
    gridSize,
    size,
    cellSize,
    seaLevel,
    hydrology,
    edge,
    lockedPads,
  );
  const roadMask = new Float32Array(gridSize * gridSize);
  const roadSurface = new Uint8Array(gridSize * gridSize);
  const roadNet = compileRoadNetwork(
    source,
    settlements,
    lockedPads,
    heights,
    roadMask,
    roadSurface,
    hydro,
    gridSize,
    cellSize,
    inputs.file,
  );
  const feat = compileWorldFeatures(source, heights, gridSize, size, cellSize, hydro, {
    settlements,
    ...roadNet,
    lockedPads,
  });
  const bioScatter = compileBiomesAndScatter(
    source,
    macro,
    hydro,
    sediment,
    settlements,
    feat.roads,
  );
  return { settlements, hydro, roadMask, roadSurface, feat, ...bioScatter };
};

/** What a world compiles against besides its own source. */
interface WorldCompileInputs {
  /** Structures resolved from the world's `import` statements, keyed by alias. */
  readonly structures: WorldStructureCatalog;
  /** Source path, for diagnostics. */
  readonly file: string;
}

/** Compiles a parsed `WorldSourceUnit` into a deterministic 1m-quantized voxel `WorldProduct`. */
export const compileWorld = (
  source: WorldSourceUnit,
  inputs: WorldCompileInputs = { structures: new Map(), file: `${source.id}.ashfox` },
): WorldProduct => {
  const macro = generateMacroTerrain(source);
  const sediment = applyTerrainErosion(
    macro.heights,
    macro.gridSize,
    macro.cellSize,
    source.terrain.erosion,
    source.terrain.seed,
  );
  const compiled = compileTerrainLayout(source, macro, sediment, inputs);
  const play = compileWorldPlayLayer(
    source,
    macro,
    compiled.roadMask,
    compiled.roadSurface,
    compiled.hydro,
    compiled.bio,
    compiled.feat,
    { settlements: compiled.settlements, lockedPads: new Uint8Array(0) },
  );
  return {
    kind: 'world',
    id: source.id,
    source,
    heightfield: play.heightfield,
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

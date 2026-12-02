import { WORLD_CLIMATES, type WorldSourceUnit } from '../../project/world/contract';
import { compileBiomesAndSplatmap, quantizeVoxelHeights } from './biome';
import { compileCaves, detectWaterfalls } from './carve';
import type { WorldProduct } from './contract';
import { compileWorldZones } from './encounters';
import { applyTerrainErosion, computeHorizonSkylight } from './erosion';
import { compileHydrology } from './hydrology';
import { compileLandmarks } from './landmark';
import { compileSettlementsAndRoads, generateWorldScatter } from './layout';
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
  roads: ReturnType<typeof compileSettlementsAndRoads>['roads'],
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
  layout: ReturnType<typeof compileSettlementsAndRoads>,
) => {
  const { caves, cavePortalMask } = compileCaves(source, heights, gridSize, size, cellSize);
  quantizeVoxelHeights(heights);
  const skylight = computeHorizonSkylight(heights, gridSize, cellSize);
  const roads = refreshRoadSlopes(layout.roads, heights, hydro.riverMask, gridSize, size);
  const waterfalls = detectWaterfalls(hydro.rivers);
  const { bridges, crossings } = compileExplicitBridges(
    source,
    heights,
    roads,
    layout.crossings,
    gridSize,
  );
  const pois = compileExplicitPois(source, heights, gridSize);
  const landmarks = compileLandmarks(source, heights, gridSize, size);
  const worldState = compileLivingWorldState(source, layout.settlements, pois, landmarks);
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
    worldState,
  };
};

const compileBiomesAndScatter = (
  source: WorldSourceUnit,
  macro: ReturnType<typeof generateMacroTerrain>,
  hydro: ReturnType<typeof compileHydrology>,
  sediment: Float32Array,
  settlements: ReturnType<typeof compileSettlementsAndRoads>['settlements'],
  roads: ReturnType<typeof compileSettlementsAndRoads>['roads'],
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
  layout: ReturnType<typeof compileSettlementsAndRoads>,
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

/** Compiles a parsed `WorldSourceUnit` into a deterministic 1m-quantized voxel `WorldProduct`. */
export const compileWorld = (source: WorldSourceUnit): WorldProduct => {
  const macro = generateMacroTerrain(source);
  const { gridSize, cellSize, heights, moisture } = macro;
  const { size, seaLevel, seed, erosion, hydrology } = source.terrain;
  const sediment = applyTerrainErosion(heights, gridSize, cellSize, erosion, seed);
  const hydro = compileHydrology(heights, moisture, gridSize, size, cellSize, seaLevel, hydrology);
  const roadMask = new Float32Array(gridSize * gridSize);
  const roadSurface = new Uint8Array(gridSize * gridSize);
  const layout = compileSettlementsAndRoads(
    source,
    heights,
    roadMask,
    roadSurface,
    hydro.riverMask,
    hydro.rivers,
    gridSize,
    cellSize,
  );
  const feat = compileWorldFeatures(source, heights, gridSize, size, cellSize, hydro, layout);
  const { bio, scatters } = compileBiomesAndScatter(
    source,
    macro,
    hydro,
    sediment,
    layout.settlements,
    feat.roads,
  );
  const play = compileWorldPlayLayer(
    source,
    macro,
    roadMask,
    roadSurface,
    hydro,
    bio,
    feat,
    layout,
  );
  return {
    kind: 'world',
    id: source.id,
    source,
    heightfield: play.heightfield,
    lakes: hydro.lakes,
    rivers: hydro.rivers,
    waterfalls: feat.waterfalls,
    crossings: feat.crossings,
    bridges: feat.bridges,
    caves: feat.caves,
    pois: feat.pois,
    landmarks: feat.landmarks,
    settlements: layout.settlements,
    roads: feat.roads,
    scatters,
    zones: play.zones,
    worldState: feat.worldState,
    navGraph: play.navGraph,
    climateOrder: WORLD_CLIMATES,
  };
};

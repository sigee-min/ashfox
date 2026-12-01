import { WORLD_CLIMATES, type WorldSourceUnit } from '../../project/world/contract';
import { compileBiomesAndSplatmap, quantizeVoxelHeights } from './biome';
import type { WorldProduct } from './contract';
import { applyTerrainErosion } from './erosion';
import { compileHydrology } from './hydrology';
import { compileSettlementsAndRoads, generateWorldScatter } from './layout';
import { generateMacroTerrain } from './macro';
import { measureRoadTerrainSlope } from './noise';

const buildHeightfield = (
  source: WorldSourceUnit,
  macro: ReturnType<typeof generateMacroTerrain>,
  roadMask: Float32Array,
  roadSurface: Uint8Array,
  hydro: ReturnType<typeof compileHydrology>,
  bio: ReturnType<typeof compileBiomesAndSplatmap>,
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

/** Compiles a parsed `WorldSourceUnit` into a deterministic 1m-quantized voxel `WorldProduct`. */
export const compileWorld = (source: WorldSourceUnit): WorldProduct => {
  const macro = generateMacroTerrain(source);
  const { gridSize, cellSize, heights, moisture, climates } = macro;
  const { size, seaLevel, seed, erosion, hydrology } = source.terrain;
  applyTerrainErosion(heights, gridSize, cellSize, erosion, seed);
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
  quantizeVoxelHeights(heights);
  const roads = refreshRoadSlopes(layout.roads, heights, hydro.riverMask, gridSize, size);
  const bio = compileBiomesAndSplatmap(
    heights,
    macro.temperature,
    moisture,
    climates,
    hydro.riverMask,
    gridSize,
    cellSize,
    seaLevel,
  );
  const scatters = generateWorldScatter(
    source,
    layout.settlements,
    roads,
    heights,
    bio.normals,
    bio.biomes,
    climates,
    hydro.riverMask,
    hydro.waterLevel,
    gridSize,
  );
  return {
    kind: 'world',
    id: source.id,
    source,
    heightfield: buildHeightfield(source, macro, roadMask, roadSurface, hydro, bio),
    lakes: hydro.lakes,
    rivers: hydro.rivers,
    bridges: layout.bridges,
    settlements: layout.settlements,
    roads,
    scatters,
    zones: source.zones,
    climateOrder: WORLD_CLIMATES,
  };
};

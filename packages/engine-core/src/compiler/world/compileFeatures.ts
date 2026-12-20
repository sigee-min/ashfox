import { checkBridgeDimensions } from './bridgeKit';
import type { WorldSourceUnit } from '../../project/world/contract';
import { quantizeVoxelHeights } from './biome';
import { gradeBridgeApproaches } from './bridgeApproach';
import type { compileSubterraneanCaves } from './subterranean';
import { detectWaterfalls, type WorldHydrologyResult } from './hydrology';
import type { WorldCompiledCave, WorldCompiledSettlement } from './contract';
import { attachRoadSurfacesToCaves, enforceCaveOverburden } from './subExtras';
import { buildCaveTunnelShortcuts, isInsideTunnelOverburden } from './tunnelRoute';
import { applyProtectedCragFracture } from './cragFracture';
import { detectRoadCrossings } from './crossings';
import { softenZonePatrolTerrains } from './encounters';
import { computeHorizonSkylight } from './erosion';
import { compileLandmarks } from './landmark';
import type { compileRoadNetwork } from './layout';
import { compileExplicitBridges } from './poi';
import { finalizeVillageColumns, sealAndMeasureRoads } from './village';

const compileRoadFeatures = (
  source: WorldSourceUnit,
  heights: Float32Array,
  gridSize: number,
  size: number,
  cellSize: number,
  hydro: WorldHydrologyResult,
  layout: WorldFeaturesLayout,
  caves: readonly WorldCompiledCave[],
) => {
  const {
    rejectBridge,
    roadNet,
    roadMask,
    roadSurface,
    roadTiles,
    roadBindings,
    lockedPads,
    floodFloor,
  } = layout;
  const tunnels = buildCaveTunnelShortcuts(caves);
  const waterfalls = detectWaterfalls(hydro.rivers, caves, hydro.waterLevel, gridSize, size);
  const bridges = compileExplicitBridges(
    source,
    heights,
    roadNet.roads,
    gridSize,
    roadNet.bridgePlans,
    floodFloor,
    hydro.waterLevel,
    hydro.riverMask,
  );
  for (const bridge of bridges) checkBridgeDimensions(bridge, rejectBridge);
  const roads = gradeBridgeApproaches(roadNet.roads, bridges, roadNet.approaches, {
    heights,
    waterLevel: hydro.waterLevel,
    seaLevel: source.terrain.seaLevel,
    roadMask,
    roadSurface,
    ...(roadTiles ? { roadTiles } : {}),
    ...(roadBindings ? { roadBindings } : {}),
    gridSize,
    size,
    riverMask: hydro.riverMask,
    lockedPads,
    floodFloor,
    tunnelSkip: (x, z) => isInsideTunnelOverburden(tunnels, x, z),
  });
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
    caves,
  });
  return { waterfalls, bridges, roads, crossings };
};

const prepareTerrainForQuantize = (
  source: WorldSourceUnit,
  heights: Float32Array,
  gridSize: number,
  size: number,
  cellSize: number,
  hydro: WorldHydrologyResult,
  settlements: readonly WorldCompiledSettlement[],
  lockedPads: Uint8Array,
  roadMask: Float32Array,
  { caves, cavePortalMask }: ReturnType<typeof compileSubterraneanCaves>,
) => {
  applyProtectedCragFracture(
    heights,
    gridSize,
    cellSize,
    source.terrain.seed,
    source.terrain.seaLevel,
    source.zones ?? [],
    hydro,
    { settlements, lockedPads, roadMask },
  );
  softenZonePatrolTerrains(
    source.zones ?? [],
    heights,
    hydro.waterLevel,
    source.terrain.seaLevel,
    lockedPads,
    roadMask,
    gridSize,
    size,
  );
  quantizeVoxelHeights(heights);
  return {
    caves: enforceCaveOverburden(caves, heights, gridSize, size),
    cavePortalMask,
  };
};

const finalizeCompiledSettlements = (
  layout: {
    readonly settlements: readonly WorldCompiledSettlement[];
    readonly floodFloor?: Float32Array;
  },
  heights: Float32Array,
  hydro: WorldHydrologyResult,
  source: WorldSourceUnit,
  gridSize: number,
  size: number,
  cellSize: number,
  roadFeat: {
    readonly roads: ReturnType<typeof compileRoadFeatures>['roads'];
    readonly bridges: ReturnType<typeof compileRoadFeatures>['bridges'];
  },
  caves: readonly WorldCompiledCave[],
) => {
  const roads = sealAndMeasureRoads(
    layout.settlements,
    {
      heights,
      baseHeights: heights,
      riverMask: hydro.riverMask,
      waterLevel: hydro.waterLevel,
      ...(layout.floodFloor ? { floodFloor: layout.floodFloor } : {}),
      gridSize,
      size,
      cellSize,
      seaLevel: source.terrain.seaLevel,
      caves,
    },
    roadFeat.roads,
    roadFeat.bridges,
  );
  const settlements = finalizeVillageColumns(
    layout.settlements,
    heights,
    gridSize,
    size,
    source.terrain.chunkSize,
  );
  return { settlements, roads };
};

/** Finalizes caves, voxel terrain quantization, roads/bridges/crossings, POIs, and landmarks. */
type WorldFeaturesLayout = {
  readonly rejectBridge: (name: string, expected: string) => never;
  readonly settlements: readonly WorldCompiledSettlement[];
  readonly roadNet: ReturnType<typeof compileRoadNetwork>;
  readonly roadSurface: Uint8Array;
  readonly roadTiles?: import('./roadProfile').RoadTileOverride extends infer T
    ? Record<number, T>
    : never;
  readonly roadBindings?: import('./biomeProfiles').RoadBindings;
  readonly lockedPads: Uint8Array;
  readonly roadMask: Float32Array;
  readonly floodFloor?: Float32Array;
  readonly cavePass: ReturnType<typeof compileSubterraneanCaves>;
};

export const compileWorldFeatures = (
  source: WorldSourceUnit,
  heights: Float32Array,
  gridSize: number,
  size: number,
  cellSize: number,
  hydro: WorldHydrologyResult,
  layout: WorldFeaturesLayout,
) => {
  const { caves, cavePortalMask } = prepareTerrainForQuantize(
    source,
    heights,
    gridSize,
    size,
    cellSize,
    hydro,
    layout.settlements,
    layout.lockedPads,
    layout.roadMask,
    layout.cavePass,
  );
  const roadFeat = compileRoadFeatures(
    source,
    heights,
    gridSize,
    size,
    cellSize,
    hydro,
    layout,
    caves,
  );
  const dressedCaves = attachRoadSurfacesToCaves(caves, roadFeat.roads);
  const finished = finalizeCompiledSettlements(
    layout,
    heights,
    hydro,
    source,
    gridSize,
    size,
    cellSize,
    roadFeat,
    dressedCaves,
  );
  return {
    caves: dressedCaves,
    cavePortalMask,
    skylight: computeHorizonSkylight(heights, gridSize, cellSize),
    bridges: roadFeat.bridges,
    waterfalls: roadFeat.waterfalls,
    crossings: roadFeat.crossings,
    ...finished,

    landmarks: compileLandmarks(source, heights, gridSize, size),
  };
};

import { checkBridgeDimensions } from './bridgeKit';
import type { WorldSourceUnit } from '../../project/world/contract';
import { quantizeVoxelHeights } from './biome';
import { alignRoadsToBridgeDecks, indexBridgeDecks } from './bridgeDeck';
import { gradeBridgeApproaches } from './bridgeApproach';
import { compileCaves, detectWaterfalls } from './carve';
import type { WorldCompiledBridge, WorldCompiledCave, WorldCompiledSettlement } from './contract';
import { attachRoadSurfacesToCaves, enforceCaveOverburden } from './subExtras';
import { sampleRoadTunnelFloorAt } from './tunnelRoute';
import { applyProtectedCragFracture } from './cragFracture';
import { detectRoadCrossings } from './crossings';
import { softenZonePatrolTerrains } from './encounters';
import { computeHorizonSkylight } from './erosion';
import type { compileHydrology } from './hydrology';
import { compileLandmarks } from './landmark';
import type { compileRoadNetwork } from './layout';
import { measureRoadTerrainSlope } from './noise';
import { compileExplicitBridges, compileExplicitPois } from './poi';
import { finalizeVillageColumns, sealSettlementLaneSteps } from './village';

const refreshRoadSlopes = (
  roads: ReturnType<typeof compileRoadNetwork>['roads'],
  bridges: readonly WorldCompiledBridge[],
  caves: readonly WorldCompiledCave[],
  heights: Float32Array,
  riverMask: Float32Array,
  gridSize: number,
  size: number,
) => {
  const deckAt = indexBridgeDecks(bridges);
  const skipDeck = (x: number, z: number) => Boolean(deckAt(x, z));
  const sampleTunnel = (x: number, z: number) => sampleRoadTunnelFloorAt(caves, x, z);
  return roads.map((road) => ({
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
            skipDeck,
            sampleTunnel,
          ),
  }));
};

const compileRoadFeatures = (
  source: WorldSourceUnit,
  heights: Float32Array,
  gridSize: number,
  size: number,
  cellSize: number,
  hydro: ReturnType<typeof compileHydrology>,
  rejectBridge: WorldFeaturesLayout['rejectBridge'],
  roadNet: ReturnType<typeof compileRoadNetwork>,
  roadMask: Float32Array,
  caves: readonly WorldCompiledCave[],
  floodFloor?: Float32Array,
) => {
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
  const aligned = gradeBridgeApproaches(
    alignRoadsToBridgeDecks(roadNet.roads, bridges),
    bridges,
    heights,
    hydro.waterLevel,
    source.terrain.seaLevel,
    roadMask,
    gridSize,
    size,
    hydro.riverMask,
  );
  const roads = refreshRoadSlopes(
    aligned,
    bridges,
    caves,
    heights,
    hydro.riverMask,
    gridSize,
    size,
  );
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
  hydro: ReturnType<typeof compileHydrology>,
  settlements: readonly WorldCompiledSettlement[],
  lockedPads: Uint8Array,
  roadMask: Float32Array,
  preCaves?: { readonly caves: readonly WorldCompiledCave[]; readonly cavePortalMask: Uint8Array },
) => {
  const { caves, cavePortalMask } =
    preCaves ?? compileCaves(source, heights, gridSize, size, cellSize, settlements);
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
  return { caves: enforceCaveOverburden(caves, heights, gridSize, size), cavePortalMask };
};

const finalizeCompiledSettlements = (
  layout: {
    readonly settlements: readonly WorldCompiledSettlement[];
    readonly floodFloor?: Float32Array;
  },
  heights: Float32Array,
  hydro: ReturnType<typeof compileHydrology>,
  source: WorldSourceUnit,
  gridSize: number,
  size: number,
  cellSize: number,
  roadFeat: {
    readonly roads: ReturnType<typeof compileRoadFeatures>['roads'];
    readonly bridges: ReturnType<typeof compileRoadFeatures>['bridges'];
  },
  caves: readonly WorldCompiledCave[] = [],
): readonly WorldCompiledSettlement[] => {
  sealSettlementLaneSteps(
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
  return finalizeVillageColumns(
    layout.settlements,
    heights,
    gridSize,
    size,
    source.terrain.chunkSize,
  );
};

/** Finalizes caves, voxel terrain quantization, roads/bridges/crossings, POIs, and landmarks. */
type WorldFeaturesLayout = {
  readonly rejectBridge: (name: string, expected: string) => never;
  readonly settlements: readonly WorldCompiledSettlement[];
  readonly roadNet: ReturnType<typeof compileRoadNetwork>;
  readonly lockedPads: Uint8Array;
  readonly roadMask: Float32Array;
  readonly floodFloor?: Float32Array;
  readonly caves?: readonly WorldCompiledCave[];
  readonly cavePortalMask?: Uint8Array;
};

export const compileWorldFeatures = (
  source: WorldSourceUnit,
  heights: Float32Array,
  gridSize: number,
  size: number,
  cellSize: number,
  hydro: ReturnType<typeof compileHydrology>,
  layout: WorldFeaturesLayout,
) => {
  const preCaves =
    layout.caves && layout.cavePortalMask
      ? { caves: layout.caves, cavePortalMask: layout.cavePortalMask }
      : undefined;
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
    preCaves,
  );
  const roadFeat = compileRoadFeatures(
    source,
    heights,
    gridSize,
    size,
    cellSize,
    hydro,
    layout.rejectBridge,
    layout.roadNet,
    layout.roadMask,
    caves,
    layout.floodFloor,
  );
  const dressedCaves = attachRoadSurfacesToCaves(caves, roadFeat.roads);
  const settlements = finalizeCompiledSettlements(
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
    settlements,
    caves: dressedCaves,
    cavePortalMask,
    skylight: computeHorizonSkylight(heights, gridSize, cellSize),
    ...roadFeat,
    pois: compileExplicitPois(source, heights, gridSize),
    landmarks: compileLandmarks(source, heights, gridSize, size),
  };
};

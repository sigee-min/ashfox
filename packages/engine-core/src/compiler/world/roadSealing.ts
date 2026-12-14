import { indexBridgeDecks } from './bridgeDeck';
import type { WorldCompiledBridge, WorldCompiledCave, WorldCompiledSettlement } from './contract';
import { sampleRoadTunnelFloorAt } from './tunnelRoute';
import type { compileRoadNetwork } from './layout';
import { measureRoadTerrainSlope } from './noise';
import { sealSettlementLaneSteps } from './village';

export const sealAndMeasureRoads = (
  settlements: readonly WorldCompiledSettlement[],
  env: Parameters<typeof sealSettlementLaneSteps>[1] & {
    readonly caves: readonly WorldCompiledCave[];
  },
  roads: ReturnType<typeof compileRoadNetwork>['roads'],
  bridges: readonly WorldCompiledBridge[],
) => {
  sealSettlementLaneSteps(settlements, env, roads, bridges);
  const { heights, riverMask, gridSize, size, caves } = env;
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

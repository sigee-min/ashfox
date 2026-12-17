import type { BridgeProfile } from './contract';
import type { CivilProfiles } from './civilProfiles';
import { bridgeStampLimit, WORLD_BRIDGE_MAX_STAMPS } from '../../project/world/limits';
import { failWorldBounds } from '../../project/world/parseSpec';
import { deckBounds, deckGrid, type DeckGrid } from './bridgeColumns';
import type { RoadPath } from './roadRaster';
import { snapEvenBridgeSpan, type ResolvedBridgePlan } from './bridgeWiden';
import type { WorldBridgeSpec, WorldSourceUnit } from '../../project/world/contract';
import type { RoadBridgeZone } from './roadGrade';
import { WorldReachTieredBins } from './spatialBins';

export const deckWidth = (width: number) => Math.max(1, Math.round(width));
export type RoadBridge = RoadBridgeZone &
  Pick<WorldBridgeSpec, 'name' | 'onRoad'> & { readonly profile: BridgeProfile };

const guardRadius = (b: RoadBridge, margin: number) => b.span * 0.5 + b.width * 0.5 + margin;

// Before routing a coarse column holds at most ceil(step) unit offsets along each axis.
const estimateDeck = ({ step }: DeckGrid, bridge: RoadBridge) => {
  const perColumn = Math.ceil(step);
  return Math.ceil(bridge.span / perColumn) * Math.ceil(bridge.width / perColumn);
};

const alignedDeck = (columns: DeckGrid, plan: ResolvedBridgePlan) => {
  if (columns.step <= 1) return plan.span * plan.width;
  const b = deckBounds(columns, plan);
  return (b.maxX - b.minX + 1) * (b.maxZ - b.minZ + 1);
};

// Commit only after every plan fits, so a failed realignment preserves all reservations.
const createDeckBudget = (columns: DeckGrid) => {
  let remaining = WORLD_BRIDGE_MAX_STAMPS;
  const costs = new Map<string, number>();
  const reservation =
    <T extends { readonly name: string }>(cells: (columns: DeckGrid, plan: T) => number) =>
    (item: RoadPath['item'], file: string, plans: readonly T[]) => {
      const previous = costs.get(item.name);
      const available = remaining + (previous ?? 0);
      if (!plans.length) {
        costs.delete(item.name);
        remaining = available;
        return 0;
      }
      let cost = 0;
      for (const plan of plans) {
        cost += cells(columns, plan);
        if (cost > available) failWorldBounds(file, item.span, bridgeStampLimit, plan.name);
      }
      remaining = available - cost;
      costs.set(item.name, cost);
      return cost;
    };
  return { reserveEstimate: reservation(estimateDeck), reserveAligned: reservation(alignedDeck) };
};

/** Resolve dimensions once for routing and synthesis. The larger detour disk covers both guard queries. */
export const indexRoadBridges = (
  source: WorldSourceUnit,
  gridSize: number,
  profiles: CivilProfiles,
  file: string,
) => {
  const owners = new Map<string, number>();
  if (source.bridges.length) {
    for (const road of source.roads) owners.set(road.name, road.width);
    for (const route of source.routes) owners.set(route.name, route.width);
  }
  const byRoad = new Map<string, RoadBridge[]>();
  const guards = new WorldReachTieredBins<RoadBridge>(1);
  for (const {
    name,
    onRoad,
    at: [x, z],
    span,
    width,
    style,
  } of source.bridges) {
    const bridge = {
      name,
      onRoad,
      x,
      z,
      span: snapEvenBridgeSpan(span),
      width: deckWidth(width ?? owners.get(onRoad)!),
      profile: profiles.authored(file, style),
    };
    const group = byRoad.get(onRoad);
    if (group) group.push(bridge);
    else byRoad.set(onRoad, [bridge]);
    guards.add(x, z, guardRadius(bridge, 4), bridge);
  }
  const nearOther = (owner: string, x: number, z: number, margin: number) =>
    source.bridges.length > 0 &&
    !(byRoad.size === 1 && byRoad.has(owner)) &&
    guards.someNear(
      x,
      z,
      0,
      (b) => b.onRoad !== owner && Math.hypot(x - b.x, z - b.z) <= guardRadius(b, margin),
    );
  return {
    ...createDeckBudget(
      deckGrid({ size: source.terrain.size, chunkSize: source.terrain.chunkSize, gridSize }),
    ),
    owned: (name: string): readonly RoadBridge[] => byRoad.get(name) ?? [],
    blocked: (owner: string, x: number, z: number) => nearOther(owner, x, z, 3),
    detour: (owner: string, x: number, z: number) => nearOther(owner, x, z, 4),
  };
};

/** The full span is the broad phase for both inclusive A* tests. */
export const indexBridgeReach = (bridges: readonly RoadBridgeZone[]) => {
  const bins = new WorldReachTieredBins<RoadBridgeZone>(1);
  for (const b of bridges) bins.add(b.x, b.z, b.span, b);
  const within = (x: number, z: number, scale: number) =>
    bins.someNear(x, z, 0, (b) => Math.hypot(x - b.x, z - b.z) <= b.span * scale);
  return {
    edge: bridges.length ? (x: number, z: number) => within(x, z, 0.55) : null,
    corridor: (x: number, z: number) => bridges.length > 0 && within(x, z, 1),
  };
};

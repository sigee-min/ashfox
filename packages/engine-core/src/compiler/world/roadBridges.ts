import { bridgeStampLimit, WORLD_BRIDGE_MAX_STAMPS } from '../../project/world/limits';
import { failWorldBounds } from '../../project/world/parseSpec';
import { worldLod0ColumnGrid, type ColumnGrid } from './columnGrid';
import { deckBounds } from './bridgeColumns';
import type { RoadPath } from './roadRaster';
import { snapEvenBridgeSpan, type ResolvedBridgePlan } from './bridgeWiden';
import type { WorldBridgeSpec, WorldSourceUnit } from '../../project/world/contract';
import type { RoadBridgeZone } from './roadGrade';
import { WorldReachTieredBins } from './spatialBins';

export const deckWidth = (width: number) => Math.max(1, Math.round(width));
export type RoadBridge = RoadBridgeZone & Pick<WorldBridgeSpec, 'name' | 'onRoad' | 'style'>;

const guardRadius = (b: RoadBridge, margin: number) => b.span * 0.5 + b.width * 0.5 + margin;

// Before routing, one coarse column can contain at most ceil(step) unit offsets.
// Once the axis and centre are known, count the distinct columns the kit will use.
const deckCells = (grid: ColumnGrid, bridge: RoadBridge | ResolvedBridgePlan) => {
  const { step } = worldLod0ColumnGrid(grid);
  if (step <= 1) return bridge.span * bridge.width;
  if (!('direction' in bridge)) {
    const perColumn = Math.ceil(step);
    return Math.ceil(bridge.span / perColumn) * Math.ceil(bridge.width / perColumn);
  }
  const b = deckBounds(grid, bridge);
  return (b.maxX - b.minX + 1) * (b.maxZ - b.minZ + 1);
};

// Each alignment pass replaces that road's reservation. Other roads keep theirs.
const createDeckBudget = () => {
  let remaining = WORLD_BRIDGE_MAX_STAMPS;
  const costs = new Map<string, number>();
  return (
    item: RoadPath['item'],
    grid: ColumnGrid,
    file: string,
    plans: readonly (RoadBridge | ResolvedBridgePlan)[],
  ) => {
    if (!plans.length && !costs.has(item.name)) return;
    const available = remaining + (costs.get(item.name) ?? 0);
    let cost = 0;
    for (const plan of plans) {
      cost += deckCells(grid, plan);
      if (cost > available) failWorldBounds(file, item.span, bridgeStampLimit, plan.name);
    }
    remaining = available - cost;
    costs.set(item.name, cost);
  };
};

/** Resolve dimensions once for routing and synthesis. The larger detour disk covers both guard queries. */
export const indexRoadBridges = (source: WorldSourceUnit) => {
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
      style,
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
    reserve: createDeckBudget(),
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

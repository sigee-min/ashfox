import type { WorldBridgeSpec, WorldSourceUnit } from '../../project/world/contract';
import type { RoadBridgeZone } from './roadGrade';
import { WorldReachTieredBins } from './spatialBins';

export const deckWidth = (width: number) => Math.max(1, Math.round(width));
export type RoadBridge = RoadBridgeZone & Pick<WorldBridgeSpec, 'name' | 'onRoad' | 'style'>;

const guardRadius = (b: RoadBridge, margin: number) => b.span * 0.5 + b.width * 0.5 + margin;

/** Resolve widths once, after preflight. The larger detour disk covers both guard queries. */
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
      span,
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

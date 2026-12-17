import type {
  WorldSourceUnit,
  WorldWaypointRef,
  WorldRoadSpec,
} from '../../../project/world/contract';
import { distToPlacementBox, placementBounds, type PlacementBox } from '../footprint';
import { radiusBounds, WorldBoundsIndex } from '../spatialBins';
import { ClearanceIndex } from './siteClearance';
import type { Xz } from './contract';
export interface IncomingRoadRef {
  readonly roadName: string;
  readonly dir: Xz;
  readonly width: number;
}

interface Approach {
  readonly roadName: string;
  readonly width: number;
  readonly target: Xz;
}

export class SettlementKeepouts {
  private readonly sites = new WorldBoundsIndex<{ name: string; at: Xz; radius: number }>();
  add(name: string, at: Xz, radius: number): void {
    this.sites.add(radiusBounds(...at, radius), { name, at, radius });
  }
  hits(box: PlacementBox, own: string): boolean {
    return this.sites.some(
      placementBounds(box),
      (s) => s.name !== own && distToPlacementBox(box, ...s.at) < s.radius,
    );
  }
}

const directions = (approaches: readonly Approach[], center: Xz): IncomingRoadRef[] => {
  const out: IncomingRoadRef[] = [];
  for (const { target, roadName, width } of approaches) {
    const dx = target[0] - center[0];
    const dz = target[1] - center[1];
    const len = Math.hypot(dx, dz);
    if (len > 1e-3) out.push({ roadName, width, dir: [dx / len, dz / len] });
  }
  return out;
};

const indexPath = (
  path: WorldRoadSpec,
  resolve: (ref: WorldWaypointRef) => Xz | undefined,
  approaches: Map<string, Approach[]>,
  corridors: ClearanceIndex,
) => {
  const refs = [path.from, ...path.through, path.to];
  const points = refs.map(resolve);
  // Through anchors receive both directions, but only endpoints own the corridor.
  const owners = [path.from, path.to].flatMap((r) => (r.kind === 'anchor' ? [r.name] : []));
  let previous: Xz | undefined;
  refs.forEach((ref, i) => {
    const point = points[i];
    if (!point) return;
    if (previous)
      corridors.add({ a: previous, b: point, halfClear: path.width * 0.5 + 4.5, owners });
    previous = point;
    if (ref.kind !== 'anchor') return;
    const list = approaches.get(ref.name);
    if (!list) return;
    for (const target of [points[i - 1], points[i + 1]]) {
      if (target) list.push({ roadName: path.name, width: path.width, target });
    }
  });
};

export interface PlanningContext {
  readonly settlements: ReadonlyMap<string, Xz>;
  readonly keepouts: Pick<SettlementKeepouts, 'hits'>;
  readonly corridors: Pick<ClearanceIndex, 'hits'>;
  readonly incoming: (name: string, center: Xz) => readonly IncomingRoadRef[];
}

const buildContext = (source: WorldSourceUnit): PlanningContext => {
  const settlements = new Map<string, Xz>();
  const approaches = new Map<string, Approach[]>();
  const keepouts = new SettlementKeepouts();
  for (const { name, at, radius } of source.settlements) {
    settlements.set(name, at);
    approaches.set(name, []);
    keepouts.add(name, at, radius);
  }
  const regions = new Map(source.regions.map((r) => [r.name, r.at]));
  const resolve = (r: WorldWaypointRef) =>
    r.kind === 'point' ? r.at : (settlements.get(r.name) ?? regions.get(r.name));
  const corridors = new ClearanceIndex();
  for (const road of source.roads) indexPath(road, resolve, approaches, corridors);
  for (const route of source.routes)
    if (route.kind !== 'ferry') indexPath(route, resolve, approaches, corridors);
  for (const br of source.bridges) {
    const halfClear = br.span * 0.5 + (br.width ?? 6) * 0.5 + 3;
    corridors.add({ a: br.at, b: br.at, halfClear, owners: [] });
  }
  return {
    settlements,
    keepouts,
    corridors,
    incoming: (name: string, center: Xz) => directions(approaches.get(name) ?? [], center),
  };
};

// Only immutable source geometry is shared. Each plan resolves directions from its adjusted plaza.
const contexts = new WeakMap<WorldSourceUnit, PlanningContext>();
export const planningContext = (source: WorldSourceUnit) => {
  let context = contexts.get(source);
  if (!context) {
    context = buildContext(source);
    contexts.set(source, context);
  }
  return context;
};

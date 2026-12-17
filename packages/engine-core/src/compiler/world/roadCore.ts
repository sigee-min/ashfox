import { clamp01 } from '@ashfox/internal-contracts';
import {
  ROAD_MARKINGS,
  ROAD_SURFACES,
  type WorldRoadSurface,
} from '../../../../library/sdk/spec/roadSurfaces';
import type { WorldBridgeSpec } from '../../project/world/contract';
import { createSurfaceLookup, type Markings } from './biome';
import {
  type BridgeProfile,
  DRY_WATER_LEVEL,
  type RoadBindings,
  type SettlementTheme,
  type WorldCompiledBridge,
  type WorldCompiledLane,
  type WorldZ3TileRole,
} from './contract';
import { type BinEntry, WorldSpatialBins } from './footprint';

export type Pt2 = readonly [number, number];

export interface RoadSpline {
  readonly pts2d: readonly (readonly [number, number])[];
  readonly legEnds: readonly number[];
}

export interface RoadBridgeZone {
  readonly x: number;
  readonly z: number;
  readonly span: number;
  readonly width: number;
}

export type RoadBridge = RoadBridgeZone &
  Pick<WorldBridgeSpec, 'name' | 'onRoad'> & { readonly profile: BridgeProfile };

export interface ApproachConstraints {
  readonly locked: readonly boolean[];
  readonly floors: readonly number[];
}

export { ROAD_SURFACES };

export const surfaceIndexOf = (surface: WorldRoadSurface): number => ROAD_SURFACES[surface].id;

export const URBAN_ROAD_SURFACE_CODES = Object.fromEntries(
  Object.entries(ROAD_MARKINGS).map(([name, marking]) => [name, marking.id]),
) as { readonly [K in keyof Markings]: Markings[K]['id'] };

export const roadSurfaceAt: ReturnType<typeof createSurfaceLookup> =
  createSurfaceLookup(ROAD_SURFACES);

export const resolveRoadSlopeTile = (
  bindings: RoadBindings,
  id: number,
  mask: number,
): WorldZ3TileRole => {
  const slope = roadSurfaceAt(id).slope;
  return bindings[mask >= slope.coreMin ? slope.coreTile : slope.edgeTile];
};

export const streetSection = (
  theme: SettlementTheme,
  lane: Pick<WorldCompiledLane, 'rank' | 'width'>,
) => {
  const wide =
    theme.avenue_min === undefined ? lane.rank === 'avenue' : lane.width >= theme.avenue_min;
  return wide ? theme.avenue : theme.road;
};

export const waypointReach = 2.5;

export const deckWidth = (width: number) => Math.max(1, Math.round(width));

export interface BridgeDeckFootprint {
  readonly position: readonly [number, number, number];
  readonly direction: readonly [number, number];
  readonly span: number;
  readonly width: number;
}

const LIP_MARGIN = 0.5;

export const coversDeck = (
  b: BridgeDeckFootprint,
  wx: number,
  wz: number,
  inner: boolean,
): boolean => {
  const dx = wx - b.position[0];
  const dz = wz - b.position[2];
  const along = Math.abs(dx * b.direction[0] + dz * b.direction[1]);
  const across = Math.abs(-dx * b.direction[1] + dz * b.direction[0]);
  return inner
    ? along < b.span * 0.5 - 1.1 && across <= b.width * 0.5 + LIP_MARGIN
    : along <= b.span * 0.5 && across <= b.width * 0.5;
};

export const isPointOnBridgeDeck = (b: BridgeDeckFootprint, wx: number, wz: number): boolean =>
  coversDeck(b, wx, wz, false);

const bridgeDeckParam = (b: BridgeDeckFootprint, wx: number, wz: number): number =>
  clamp01(
    ((wx - b.position[0]) * b.direction[0] + (wz - b.position[2]) * b.direction[1]) / b.span + 0.5,
  );

export const bridgeDeckHeightAt = (b: WorldCompiledBridge, wx: number, wz: number): number => {
  const t = bridgeDeckParam(b, wx, wz);
  const [ya, yb] = b.deckEnds;
  return ya + (yb - ya) * t + (b.position[1] - (ya + yb) * 0.5) * 4 * t * (1 - t);
};

export const deckCandidates = <T extends BridgeDeckFootprint>(
  decks: readonly T[],
  margin: number,
): ((x: number, z: number) => readonly BinEntry<T>[]) => {
  const span = decks.reduce((size, b) => Math.max(size, b.span / 32, b.width / 32), 16);
  const bins = new WorldSpatialBins<T>(span);
  const empty: readonly never[] = [];
  for (const deck of decks) {
    const [x, , z] = deck.position;
    const [dx, dz] = deck.direction;
    const along = deck.span * 0.5 + margin;
    const across = deck.width * 0.5 + margin;
    const rx = Math.abs(dx) * along + Math.abs(dz) * across;
    const rz = Math.abs(dz) * along + Math.abs(dx) * across;
    bins.add({ minX: x - rx, maxX: x + rx, minZ: z - rz, maxZ: z + rz }, deck);
  }
  return (x, z) => bins.at(x, z) ?? empty;
};

type DeckLookup = (x: number, z: number) => WorldCompiledBridge | undefined;

const deckIndexes = new WeakMap<
  readonly WorldCompiledBridge[],
  ReturnType<typeof buildDeckIndex>
>();

const buildDeckIndex = (bridges: readonly WorldCompiledBridge[]) => {
  const candidates = deckCandidates(bridges, LIP_MARGIN);
  const lookup: DeckLookup = (x, z) =>
    candidates(x, z).find(({ value }) => isPointOnBridgeDeck(value, x, z))?.value;
  return { lookup, candidates };
};

export const getDeckIndex = (bridges: readonly WorldCompiledBridge[]) => {
  const cached = deckIndexes.get(bridges);
  if (cached) return cached;
  const index = buildDeckIndex(bridges);
  deckIndexes.set(bridges, index);
  return index;
};

export const indexBridgeDecks = (bridges: readonly WorldCompiledBridge[]): DeckLookup =>
  getDeckIndex(bridges).lookup;

export const findBridgeDeckAt = (
  bridges: readonly WorldCompiledBridge[],
  wx: number,
  wz: number,
): WorldCompiledBridge | undefined => indexBridgeDecks(bridges)(wx, wz);

type RoadPoint = [number, number, number];

const clampEdge = (cur: RoadPoint, anchor: RoadPoint, limit: number): boolean => {
  const delta = Math.hypot(cur[0] - anchor[0], cur[2] - anchor[2]) * limit;
  const height = Math.max(anchor[1] - delta, Math.min(anchor[1] + delta, cur[1]));
  if (Object.is(height, cur[1])) return false;
  cur[1] = height;
  return true;
};

const sweep = (
  out: RoadPoint[],
  start: number,
  end: number,
  step: 1 | -1,
  limit: number,
): boolean => {
  let changed = false;
  for (let i = start + step; i !== end; i += step) {
    if (clampEdge(out[i]!, out[i - step]!, limit)) changed = true;
  }
  return changed;
};

const clampLockedSpan = (out: RoadPoint[], a: number, b: number, limit: number): void => {
  if (b - a <= 1) return;
  let spanLen = 0;
  for (let i = a + 1; i <= b; i += 1) {
    spanLen += Math.hypot(out[i]![0] - out[i - 1]![0], out[i]![2] - out[i - 1]![2]);
  }
  const dy = Math.abs(out[b]![1] - out[a]![1]);
  const effLimit = spanLen > 1e-3 ? Math.max(limit, (dy / spanLen) * 1.001) : limit;
  for (let pass = 0; pass < 16; pass += 1) {
    const forward = sweep(out, a, b, 1, effLimit);
    const backward = sweep(out, b, a, -1, effLimit);
    if (!forward && !backward) break;
  }
};

const floorLimit = (
  out: RoadPoint[],
  floors: readonly number[],
  start: number,
  end: number,
  step: 1 | -1,
  limit: number,
) => {
  let distance = 0;
  for (let i = start + step; i !== end; i += step) {
    const p = out[i]!,
      prev = out[i - step]!;
    distance += Math.hypot(p[0] - prev[0], p[2] - prev[2]);
    if (distance > 0) limit = Math.max(limit, (floors[i]! - out[start]![1]) / distance);
  }
  return limit;
};

const raiseToFloors = (
  out: RoadPoint[],
  floors: readonly number[],
  start: number,
  end: number,
  step: 1 | -1,
  limit: number,
) => {
  let min = -Infinity;
  for (let i = start + step; i !== end; i += step) {
    const p = out[i]!,
      prev = out[i - step]!;
    min = Math.max(floors[i]!, min - limit * Math.hypot(p[0] - prev[0], p[2] - prev[2]));
    p[1] = Math.max(p[1], min);
  }
};

export const clampPolylineSlopes = (
  out: RoadPoint[],
  limit: number,
  locked: readonly boolean[],
  floors: readonly number[] = [],
): void => {
  let start = 0;
  while (start < out.length - 1) {
    let end = start + 1;
    let hasFloor = false;
    while (end < out.length - 1 && !locked[end]) {
      if (floors.length && floors[end]! > DRY_WATER_LEVEL) hasFloor = true;
      end++;
    }
    if (hasFloor) {
      const forward = floorLimit(out, floors, start, end, 1, limit);
      const feasible = floorLimit(out, floors, end, start, -1, forward);
      clampLockedSpan(out, start, end, feasible);
      raiseToFloors(out, floors, start, end, 1, feasible);
      raiseToFloors(out, floors, end, start, -1, feasible);
    } else clampLockedSpan(out, start, end, limit);
    start = end;
  }
};

export const distance = (a: Pt2, b: Pt2) => Math.hypot(a[0] - b[0], a[1] - b[1]);

export interface Sample {
  readonly point: Pt2;
  readonly index: number;
}

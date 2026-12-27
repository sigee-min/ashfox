/**
 * Public entry point for deterministic street, square and lot solving.
 * Owner: compiler/world/frontage (#3717).
 * Guarantees: street sections as their class states them, streets that never run side by side
 * without room between them, every input path and plaza present or an error naming it (a plaza
 * with tolerance at the nearest fitting site, reported when moved), streets led by the ground and
 * grown until the exact lot counts fit, crossings, bands, one network distance from the plazas,
 * and squares where streets end or meet. The search is bounded: at most one stretch for each
 * requested lot and path, each taken back at most once, none once the streets leave less land than
 * the footprints need, and none for a lot that must stand on a square. A failure says whether the
 * zone has no ground for the lots or the search ended without a result. Every door of a lot has
 * its walk before the lot is taken, and the lot states the stretch of frontage those walks end on.
 */
import { shapeWalks, type HeldWalks } from '../access';
import { assemble, edgesOf, type Assembly } from './assemble';
import { endStreets } from './ends';
import { coverAt, fail, gridIndex, isLandCell, isSafeCoord } from './grid';
import { finishLot } from './interval';
import { doorOf, solveLots, type DoorLog, type SolvedLot, type SolvedLots } from './lots';
import { solveNetwork, type Builder, type Demand, type Network } from './network';
import { groundFor } from './places';
import type { FrontageError, FrontageInput, FrontageResult, UsableGrid } from './types';

export { coverAt, crossOffsets, sideOf } from './grid';
export { toWater } from './waterfront';
export type {
  Band,
  Bounds2,
  Cardinal,
  Cell2,
  CoverCurve,
  DoorBlock,
  DoorSocket,
  FailIds,
  FootprintEnvelope,
  FrontInterval,
  FrontageError,
  FrontageErrorCode,
  FrontageInput,
  FrontageResult,
  LotBoundary,
  LotDoor,
  LotRequest,
  PathInput,
  PathRank,
  PlazaInput,
  PublicCell,
  PublicEdge,
  QuarterTurn,
  SideCell,
  StreetClass,
  StreetLot,
  StreetSquare,
  SurfaceKind,
  UsableGrid,
  WalkCell,
  Waterline,
  ZoneScale,
  ZoneSpec,
} from './types';

const validGrid = (g: UsableGrid): boolean => {
  const n = g.sizeX * g.sizeZ;
  return (
    isSafeCoord(g.minX) &&
    isSafeCoord(g.minZ) &&
    Number.isInteger(g.sizeX) &&
    Number.isInteger(g.sizeZ) &&
    g.sizeX > 0 &&
    g.sizeZ > 0 &&
    isSafeCoord(g.minX + g.sizeX) &&
    isSafeCoord(g.minZ + g.sizeZ) &&
    g.usable.length === n &&
    g.water.length === n &&
    g.heightTicks.length === n &&
    g.waterLevelTicks.length === n
  );
};
const badPlaza = (input: FrontageInput): string | null => {
  for (const pl of input.plazas ?? []) {
    if (!pl.size.every((v) => Number.isInteger(v) && v >= 1)) return pl.id;
    const { tolerance = 0 } = pl;
    if (!Number.isInteger(tolerance) || tolerance < 0) return pl.id;
    if (pl.center && (!Number.isInteger(pl.center.x) || !Number.isInteger(pl.center.z)))
      return pl.id;
  }
  return null;
};

/** What the land and shore requests take of the streets; without any, a street's own width. */
const demandOf = ({ placements = [], paths, zone }: FrontageInput): Demand => {
  const cover = coverAt(zone.cover, 0);
  let length = 0;
  let front = Infinity;
  let depth = Infinity;
  for (const { count, footprint: fp, support } of placements) {
    if (support === 'water') continue;
    const deep = fp.face.dz !== 0 ? fp.sizeZ : fp.sizeX;
    const wide = fp.sizeX + fp.sizeZ - deep;
    length += count * (wide + Math.round(wide * (1 / cover - 1)));
    front = Math.min(front, wide);
    depth = Math.min(depth, deep + 1);
  }
  if (front !== Infinity) return { length, front, depth };
  const width = Math.max(1, ...paths.map((path) => path.street.width));
  return { length: 0, front: width, depth: width };
};

/** The cells the footprints on land take, and those the zone has for them at all. */
const groundOf = ({ grid, placements = [] }: FrontageInput) => {
  const required = placements.reduce(
    (sum, { count, footprint, support = 'land' }) =>
      sum + (support === 'land' ? count * footprint.sizeX * footprint.sizeZ : 0),
    0,
  );
  let available = 0;
  for (let i = 0; i < grid.usable.length; i += 1) if (isLandCell(grid, i)) available += 1;
  return { required, available };
};

/**
 * Whether the streets and their bands leave land for all the footprints. A longer network takes
 * more of it, so none can place what does not fit here.
 */
const leavesRoom = (input: FrontageInput, { publicCells, sides }: Assembly): boolean => {
  const { grid } = input;
  const covered = new Set<number>();
  for (const { x, z } of [...publicCells, ...sides]) {
    const i = gridIndex(grid, x, z);
    if (isLandCell(grid, i)) covered.add(i);
  }
  const { required, available } = groundOf(input);
  return available - covered.size >= required;
};

/**
 * A lot the streets could not place: the zone has too little ground, which is proven, or the
 * bounded search ended without a layout, which proves nothing.
 */
const failure = (
  input: FrontageInput,
  builder: Builder,
  doorLog: DoorLog,
  error: FrontageError,
): FrontageError => {
  const ground = groundOf(input);
  if (ground.available < ground.required) {
    const { requestId, lotId } = error;
    return { code: 'no_frontage', constraint: 'no_ground', requestId, lotId, ...ground };
  }
  return { ...error, code: 'search_exhausted', layout: layoutOf(input, builder, doorLog, error) };
};

/** What stands on the streets laid, and what bars the ground for the house that does not. */
const layoutOf = (
  input: FrontageInput,
  builder: Builder,
  doorLog: DoorLog,
  { requestId }: FrontageError,
): FrontageError['layout'] => {
  const { grid, placements = [] } = input;
  const net = builder.network();
  const full = assemble(input, net, [], net.streets);
  if (!full.ok) return undefined;
  const { lots = [] } = solveLots(input, input.maxCutFill, net, full.built, doorLog, true);
  const held = new Uint8Array(grid.sizeX * grid.sizeZ);
  for (const { x, z } of [...full.built.publicCells, ...full.built.sides])
    held[gridIndex(grid, x, z)] = 1;
  for (const { bounds: b } of lots) {
    for (let z = b.minZ; z <= b.maxZ; z += 1)
      held.fill(1, gridIndex(grid, b.minX, z), gridIndex(grid, b.maxX, z) + 1);
  }
  const { footprint } = placements.find((request) => request.sourceId === requestId)!;
  return {
    stand: lots.length,
    asked: placements.reduce((sum, request) => sum + request.count, 0),
    size: [footprint.sizeX, footprint.sizeZ],
    ...groundFor(grid, footprint, held),
  };
};

type Solved =
  | {
      readonly ok: true;
      readonly built: Assembly;
      readonly lots: SolvedLot[];
      readonly held: HeldWalks;
      readonly written: readonly SolvedLot[];
      readonly extended: Extract<SolvedLots, { ok: true }>['extended'];
    }
  | {
      readonly ok: false;
      readonly error: FrontageError;
      readonly roomy?: boolean;
      /** The lots that stood before the one that found no place. */
      readonly lots?: SolvedLot[];
      readonly written?: readonly SolvedLot[];
    };

const solveOnce = (input: FrontageInput, builder: Builder, doorLog: DoorLog): Solved => {
  const net = builder.network();
  const full = assemble(input, net, [], net.streets);
  if (!full.ok) return full;
  const placed = solveLots(input, input.maxCutFill, net, full.built, doorLog);
  if (!placed.ok) return { ...placed, roomy: leavesRoom(input, full.built) };
  return { ...placed, built: full.built };
};

/** Whether what failed wants a street: a request on land or a shore. */
const wantsStreet = (input: FrontageInput, error: FrontageError): boolean => {
  const request = input.placements?.find((entry) => entry.sourceId === error.requestId);
  const short = error.constraint !== 'missing_front_path' && error.code !== 'invalid_input';
  return short && request !== undefined && request.support !== 'water';
};

/** New streets never add frontage to a square, so they cannot place a lot that must stand on one. */
const onSquare = (input: FrontageInput, { requestId }: FrontageError): boolean => {
  const front = input.placements!.find((entry) => entry.sourceId === requestId)!.front;
  return input.plazas?.some((plaza) => plaza.id === front) ?? false;
};

/** Adds stretches until every lot stands, taking one back when the next gains nothing. */
const growUntilPlaced = (input: FrontageInput, builder: Builder, doorLog: DoorLog): Solved => {
  const attempt = (): Solved => solveOnce(input, builder, doorLog);
  let solved = attempt();
  // Growth leaves alone what stands on a front the author wrote.
  builder.reserve(solved.written ?? []);
  // Why the declared streets could not take a lot says more than what the longest network ran into.
  const declared = solved.ok ? undefined : solved.error;
  const asked = (input.placements ?? []).reduce((sum, request) => sum + request.count, 0);
  const limit = asked + input.paths.length;
  let grown = 0;
  while (!solved.ok && solved.roomy && wantsStreet(input, solved.error)) {
    if (onSquare(input, solved.error)) break;
    const { requestId } = solved.error;
    const front = input.placements!.find((request) => request.sourceId === requestId)!.front;
    if (grown < limit && builder.grow(front, solved.lots ?? [], requestId)) {
      grown += 1;
      const next = attempt();
      if (next.ok || wantsStreet(input, next.error)) solved = next;
      else if (!builder.retreat()) break;
      continue;
    }
    // With the last stretch spent, taking one back only loses streets.
    if (grown >= limit || !builder.retreat()) break;
  }
  if (solved.ok || !wantsStreet(input, solved.error)) return solved;
  const { error } = solved;
  const why = declared?.requestId === error.requestId ? declared! : error;
  const { constraint, bankDistance } = why;
  const door = doorOf(
    doorLog,
    input.placements!.find((r) => r.sourceId === error.requestId)!,
  );
  return {
    ok: false,
    error: failure(input, builder, doorLog, { ...error, constraint, bankDistance, door }),
  };
};

/** Where the layout is not where it was asked: plazas off their centre, lots off a front. */
const departures = (
  { plazas }: FrontageInput,
  net: Network,
  extended: Extract<SolvedLots, { ok: true }>['extended'],
) => {
  const movedPlazas = net.plazas.flatMap(({ id, center }) => {
    const from = plazas?.find((p) => p.id === id)?.center ?? center;
    const [dx, dz] = [center.x - from.x, center.z - from.z];
    return dx || dz ? [{ id, dx, dz }] : [];
  });
  return {
    ...(movedPlazas.length > 0 ? { movedPlazas } : {}),
    ...(extended.length > 0 ? { extended } : {}),
  };
};

/** Solves plazas, streets, squares, global distances and exact-count lots. */
export const solveFrontage = (input: FrontageInput): FrontageResult => {
  const { grid, zone, tileBlocks, maxCutFill } = input;
  if (!Number.isInteger(input.seed)) return fail('invalid_input', 'invalid_seed');
  if (!Number.isInteger(tileBlocks) || tileBlocks < 1)
    return fail('invalid_input', 'invalid_tile_blocks');
  if (!Number.isInteger(maxCutFill) || maxCutFill < 0)
    return fail('invalid_input', 'invalid_max_cut_fill');
  const walks = input.placements?.some((request) => request.footprint.doors.length > 0);
  const { walkWidth = 0 } = input;
  if (walks && (!Number.isInteger(walkWidth) || walkWidth < 1))
    return fail('invalid_input', 'invalid_walk_width');
  if (zone.cover.cover.length === 0 || zone.cover.cover.some((c) => !(c > 0 && c <= 1))) {
    return fail('invalid_input', 'invalid_density');
  }
  if (!validGrid(grid)) return fail('invalid_input', 'invalid_grid');
  const badId = badPlaza(input);
  if (badId !== null) return fail('invalid_input', 'plaza_invalid', { pathId: badId });
  const demand = demandOf(input);
  const network = solveNetwork(input, demand, maxCutFill);
  if (!network.ok) return network;
  const { builder } = network;
  const doorLog: DoorLog = {
    blocked: new Map(),
    housed: new Set(),
    walks: new Map(),
    seats: new Map(),
  };
  let solved = growUntilPlaced(input, builder, doorLog);
  if (!solved.ok) return solved;
  const undo = builder.close();
  if (undo) {
    const closed = solveOnce(input, builder, doorLog);
    if (closed.ok) solved = closed;
    else undo();
  }
  const { built, lots: taken, held, extended } = solved;
  const { net, squares } = endStreets(input, built, builder.network(), taken, held);
  const full = assemble(input, net, squares, net.streets);
  if (!full.ok) return full;
  const { publicCells, publicMap, sides, rootCell } = full.built;
  const edges = edgesOf(input, full.built, net.streets);
  // A lot names cells of the streets it was taken from, which may be a square's ground now.
  const before = new Map(built.publicCells.map((cell) => [cell.id, cell]));
  const now = (id: string) => {
    const cell = before.get(id)!;
    return publicMap.get(gridIndex(grid, cell.x, cell.z))!;
  };
  const lots = taken.map((lot) =>
    lot.support === 'water' ? lot : finishLot(lot, now, edges, net.plazas),
  );
  return {
    ok: true,
    publicCells,
    sides,
    squares,
    edges,
    lots,
    walk: shapeWalks(held, publicCells),
    rootCell,
    ...departures(input, net, extended),
    effort: builder.spent(),
  };
};

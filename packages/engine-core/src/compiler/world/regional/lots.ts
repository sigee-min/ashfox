/**
 * Lots and doors of one zone. Each placement is one LotRequest, numbered within its `place`
 * block; its structure is `use[number % use.length]` while that house fits a lot. Every entrance
 * gets a walk, so a lot with a door that cannot be reached is no place for the house: it is barred
 * and the zone solved again. After MAX_BARRED_PER_BLOCK bars the house turns to its next front
 * port, or leaves its lots to the next house; the last house tries every lot. When nothing fits
 * the build fails with the house, the door and the obstacle.
 */
import type { SourceSpan } from '../../../project/source/contract';
import { hasValidExteriorPort, type WorldBlockIntent } from '../../../project/world/intent';
import { resolveAccessBatch, type AccessBatchResult, type WalkCell } from '../access';
import {
  solveFrontage,
  type Bounds2,
  type Cell2,
  type FootprintEnvelope,
  type FrontageInput,
  type FrontageResult,
  type LotBoundary,
  type QuarterTurn,
  type LotRequest,
} from '../frontage';
import { contactCells } from './contact';
import { contentOf } from './lookup';
import { gridWaterline } from './measure';
import {
  closedPort,
  shapeOf,
  turnedCell,
  worldCell,
  type ShapePort,
  type StructureShape,
} from './shape';
import type { ZoneGround } from './terrain';
import {
  RegionalFailure,
  type ContactCell,
  type PlacedStructure,
  type RegionalPack,
} from './types';
import {
  accessRequest,
  walkGround,
  wetCell,
  type DoorObstacle,
  type StandingLot,
} from './walkGround';

/** Each bar solves the zone again (about 0.1 s for 60 houses); a few blocked doors need few. */
const MAX_BARRED_PER_BLOCK = 16;
const PLACE_DIGITS = 5;
const AREA_LIMIT = 1_000_000;

/**
 * Frontage solves requests in ID order, so the ID puts the hardest first: a block that names its
 * front, then the larger footprint. The block and number stay readable behind the bar.
 */
const requestId = (block: WorldBlockIntent<'place'>, place: number, lot: FootprintEnvelope) => {
  const size = String(AREA_LIMIT - lot.sizeX * lot.sizeZ).padStart(7, '0');
  const number = String(place).padStart(PLACE_DIGITS, '0');
  return `${block.front === undefined ? 1 : 0}.${size}|${block.symbol}#${number}`;
};

const placeOf = (sourceId: string) => {
  const [symbol, place] = sourceId.slice(sourceId.indexOf('|') + 1).split('#');
  return { symbol: symbol!, place: Number(place) };
};

interface Member {
  readonly packId: string;
  readonly shape: StructureShape;
  /** The front ports to try, in order. */
  readonly ports: readonly ShapePort[];
}

interface BlockState {
  readonly block: WorldBlockIntent<'place'>;
  readonly members: readonly Member[];
  /** Per member: the front port in use, past the last for a house that fits no lot, and the
   * barred lot entries. */
  readonly port: number[];
  barred: Cell2[][];
  bars: number;
}

export interface LotStats {
  frontageSolves: number;
  accessBatches: number;
  barredEntries: number;
  portChanges: number;
}

export interface LotPlan {
  readonly frontage: Extract<FrontageResult, { readonly ok: true }>;
  readonly structures: readonly PlacedStructure[];
  readonly walk: AccessBatchResult['reservedWalk'];
  /** Under the eaves, from each footprint edge to its doorway. */
  readonly porches: readonly WalkCell[];
  readonly contacts: readonly ContactCell[];
}

interface LotContext {
  readonly input: FrontageInput;
  readonly ground: ZoneGround;
  readonly blocks: readonly WorldBlockIntent<'place'>[];
  readonly packs: readonly RegionalPack[];
  /** Cells across the walks of the zone; stated by a zone that places structures. */
  readonly walkWidth: number | undefined;
  readonly spanOf: (symbol: string) => SourceSpan;
  readonly stats: LotStats;
}

/** A lot of one solve, with the block and member it was asked for. */
interface SitedLot extends StandingLot {
  readonly state: BlockState;
  readonly member: number;
}

const memberOf = (context: LotContext, block: WorldBlockIntent<'place'>): BlockState => {
  const members = block.use.map((ref): Member => {
    const content = contentOf(context.packs, ref, 'structure', block.span);
    const shape = shapeOf(content.grid, ref.ports ?? []);
    // Every door gets a walk; a house with none, or one afloat, is only placed.
    const walked = block.support !== 'water' && hasValidExteriorPort(ref.ports);
    if (walked && shape.shut.length > 0) {
      const [portId] = shape.shut;
      const message = `The door ${portId} of "${ref.id}" has no walk from its doorway outwards.`;
      throw new RegionalFailure({ code: 'world.unreachable-door', message, span: block.span });
    }
    const ports = !walked && shape.ports.length === 0 ? [closedPort(content.grid)] : shape.ports;
    if (ports.length === 0) {
      const message = `"${ref.id}" has no exterior port with a walk from its doorway outwards.`;
      throw new RegionalFailure({ code: 'world.no-front-port', message, span: block.span });
    }
    // Afloat, only the hull under the water asks for depth; the rest may overhang.
    const hull = block.support === 'water' ? gridWaterline(content.grid) : undefined;
    const hulled = ports.map((port) => ({
      ...port,
      footprint: { ...port.footprint, waterline: hull?.draftTicks ? hull : undefined },
    }));
    return { packId: ref.id, shape, ports: hulled };
  });
  return { block, members, port: members.map(() => 0), barred: members.map(() => []), bars: 0 };
};

const fits = ({ members, port }: BlockState, member: number) =>
  port[member]! < members[member]!.ports.length;

/** The house of a place: its turn in `use`, or the next one that still fits a lot. */
const memberAt = (state: BlockState, place: number) => {
  let member = place % state.members.length;
  while (!fits(state, member)) member = (member + 1) % state.members.length;
  return member;
};

const requestsOf = (state: BlockState): LotRequest[] =>
  Array.from({ length: state.block.count }, (_, place) => {
    const member = memberAt(state, place);
    const footprint = state.members[member]!.ports[state.port[member]!]!.footprint;
    return {
      sourceId: requestId(state.block, place, footprint),
      front: state.block.front,
      support: state.block.support,
      count: 1,
      footprint,
      barred: state.barred[member],
    };
  });

/** Where cell (0, 0) of a turned structure stands when its footprint fills `box`. */
const originOf = (shape: StructureShape, rotation: QuarterTurn, box: Bounds2) => {
  const first = turnedCell(rotation, 0, 0);
  const last = turnedCell(rotation, shape.sizeX - 1, shape.sizeZ - 1);
  return { x: box.minX - Math.min(first.x, last.x), z: box.minZ - Math.min(first.z, last.z) };
};

const siteLot = (seed: number, state: BlockState, place: number, lot: LotBoundary): SitedLot => {
  const member = memberAt(state, place);
  const { shape, ports, packId } = state.members[member]!;
  const port = ports[state.port[member]!]!;
  const box = lot.footprintBounds;
  const origin = { ...originOf(shape, lot.rotation, box), y: lot.padTick };
  const structure: PlacedStructure = {
    id: `lot:${seed}:${state.block.symbol}:${box.minX}:${box.minZ}`,
    blockSymbol: state.block.symbol,
    packId,
    ordinal: place,
    support: state.block.support,
    origin,
    rotation: lot.rotation,
    footprint: box,
    lot: lot.bounds,
    frontPathId: lot.support === 'water' ? undefined : lot.frontPathId,
    bottomTick: origin.y + shape.minTick,
    topTick: origin.y + shape.maxTick,
    doors: [],
  };
  return { state, member, port, shape, lot, structure };
};

const connectDoors = (
  context: LotContext,
  frontage: LotPlan['frontage'],
  sites: readonly SitedLot[],
  contacts: readonly ContactCell[],
) => {
  const open = sites.filter((site) => site.state.block.support !== 'water');
  if (open.length === 0) return null;
  context.stats.accessBatches += 1;
  const { terrain, volumes } = walkGround(context.ground, frontage, sites, contacts);
  const targets = frontage.publicCells.map((cell) => ({
    targetId: cell.id,
    x: cell.x,
    z: cell.z,
    y: cell.y,
  }));
  const walkWidth = context.walkWidth!;
  const options = { seed: context.input.seed, maxSearchRadius: 24, walkWidth };
  // Every declared entrance has a walk of its own, not only the one that faces the lot's street.
  const requests = open.flatMap(({ structure, shape }) =>
    shape.ports.map((port) => accessRequest(structure, port)),
  );
  return resolveAccessBatch(terrain, targets, volumes, requests, options);
};

/** The next front port of the failing house; when no house of the block fits, the build ends. */
const turnPort = (context: LotContext, { site, portId, obstacle }: Blocked): void => {
  const { state, member, structure } = site;
  state.port[member]! += 1;
  state.barred[member] = [];
  state.bars = 0;
  context.stats.portChanges += 1;
  if (state.members.some((_, other) => fits(state, other))) return;
  const at = `(${obstacle.x}, ${obstacle.z}) at tick ${obstacle.y}`;
  const by = obstacle.sourceId ? ` by ${obstacle.sourceId}` : '';
  const house = `"${structure.packId}" (${structure.id})`;
  const message = `The door ${portId} of ${house} cannot be reached: ${obstacle.reason}${by} at ${at}.`;
  throw new RegionalFailure({
    code: 'world.unreachable-door',
    message,
    span: state.block.span,
    lotId: structure.id,
    portId,
    obstacle,
  });
};

const frontageFailure = (
  context: LotContext,
  error: Extract<FrontageResult, { readonly ok: false }>['error'],
): RegionalFailure => {
  const subject = error.requestId
    ? placeOf(error.requestId).symbol
    : (error.pathId ?? context.input.zone.id);
  const { constraint, required, available, frontage } = error;
  const count =
    constraint === 'plaza_no_room'
      ? ` (needs a tolerance of ${required} blocks, has ${available})`
      : constraint === 'no_ground'
        ? ` (the houses take ${required} cells, the zone has ${available} free)`
        : ` (${available} of ${required} found)`;
  const room = required === undefined ? '' : count;
  const searched = frontage
    ? ` The search ended without a layout, which does not prove that none exists: the houses ask ${frontage.required} blocks of frontage, the streets laid have ${frontage.available}.`
    : '';
  const where = `Zone "${context.input.zone.id}" cannot be laid out at "${subject}"`;
  const message = `${where} with seed ${context.input.seed}: ${constraint}${room}.${searched}`;
  return new RegionalFailure({
    code: `world.${error.code}`,
    message,
    span: context.spanOf(subject),
    ...(error.lotId ? { lotId: error.lotId } : {}),
  });
};

type Results = ReadonlyMap<string, AccessBatchResult['results'][number]>;
type Blocked = {
  readonly site: SitedLot;
  readonly portId: string;
  readonly obstacle: DoorObstacle;
};

/** The solved walks to the entrances of a lot; none when it asks for no connection. */
const walksOf = ({ structure, shape }: SitedLot, results: Results) =>
  shape.ports.flatMap((port) => {
    const result = results.get(accessRequest(structure, port).port.portId);
    return result ? [{ port, result }] : [];
  });

/** Lots under water and lots with a door that has no way to a street. */
const blockedLots = (
  context: LotContext,
  sites: readonly SitedLot[],
  results: Results,
): Blocked[] =>
  sites.flatMap((site) => {
    const flooded = wetCell(context.ground, site.lot);
    if (flooded) return [{ site, portId: site.port.portId, obstacle: flooded }];
    for (const { port, result } of walksOf(site, results)) {
      if (result.ok) continue;
      const blocker = result.blockers[0] ?? result.threshold;
      return [{ site, portId: port.portId, obstacle: { ...blocker, reason: result.reason } }];
    }
    return [];
  });

/** Bars the entry of each blocked lot, or turns its member to the next port. */
const barEntries = (
  context: LotContext,
  blocked: readonly Blocked[],
  last: Map<BlockState, Blocked>,
): void => {
  for (const failed of blocked) {
    const { state, member, lot } = failed.site;
    // A lot afloat has no entry to bar.
    if (lot.support === 'water') turnPort(context, failed);
    if (lot.support === 'water') continue;
    // A port turned by an earlier failure of this round already starts afresh.
    if (state.members[member]!.ports[state.port[member]!] !== failed.site.port) continue;
    state.barred[member]!.push({ x: lot.entryCell.x, z: lot.entryCell.z });
    state.bars += 1;
    context.stats.barredEntries += 1;
    last.set(state, failed);
    const another =
      state.port[member]! + 1 < state.members[member]!.ports.length ||
      state.members.some((_, other) => other !== member && fits(state, other));
    if (state.bars > MAX_BARRED_PER_BLOCK && another) turnPort(context, failed);
  }
};

const withDoors = (site: SitedLot, results: Results): PlacedStructure => {
  const doors = walksOf(site, results).flatMap(({ port, result }) => {
    if (!result.ok) return [];
    const { portId: id, threshold, outward, targetId } = result;
    return [{ id, threshold, outward, width: port.width, targetId }];
  });
  return { ...site.structure, doors };
};

const porchesOf = (sites: readonly SitedLot[], results: Results): LotPlan['porches'] =>
  sites.flatMap((site) =>
    walksOf(site, results).flatMap(({ port }) =>
      port.porch.map((at) => ({ ...worldCell(site.structure, at), y: site.structure.origin.y })),
    ),
  );

/** Bars used up the frontage: the block that was barred turns to its next port. */
const retreat = (
  context: LotContext,
  error: Extract<FrontageResult, { readonly ok: false }>['error'],
  last: ReadonlyMap<BlockState, Blocked>,
): void => {
  const subject = error.requestId ? placeOf(error.requestId).symbol : undefined;
  const failed = [...last].find(([state]) => state.block.symbol === subject && state.bars > 0);
  if (!failed) throw frontageFailure(context, error);
  turnPort(context, failed[1]);
};

export const solveLotsAndDoors = (context: LotContext): LotPlan => {
  const states = [...context.blocks]
    .sort((left, right) => (left.symbol < right.symbol ? -1 : 1))
    .map((block) => memberOf(context, block));
  const last = new Map<BlockState, Blocked>();
  for (;;) {
    const placements = states.flatMap(requestsOf);
    context.stats.frontageSolves += 1;
    const frontage = solveFrontage({ ...context.input, placements });
    if (!frontage.ok) {
      retreat(context, frontage.error, last);
      continue;
    }
    const sites = frontage.lots.map((lot) => {
      const { symbol, place } = placeOf(lot.sourceId);
      const state = states.find((entry) => entry.block.symbol === symbol)!;
      return siteLot(context.input.seed, state, place, lot);
    });
    const contacts = contactCells(context.ground, sites);
    const batch = connectDoors(context, frontage, sites, contacts);
    const results: Results = new Map(batch?.results.map((result) => [result.portId, result]));
    const blocked = blockedLots(context, sites, results);
    if (blocked.length > 0) {
      barEntries(context, blocked, last);
      continue;
    }
    const structures = sites.map((site) => withDoors(site, results));
    const walk = batch?.reservedWalk ?? [];
    return { frontage, structures, walk, porches: porchesOf(sites, results), contacts };
  }
};

/**
 * Lots and doors of one zone. Each placement is one LotRequest, numbered within its `place`
 * block; its structure is `use[number % use.length]` while that house fits a lot. Frontage takes a
 * lot only when every door has its walk, so nothing is placed and then walked. A house whose doors
 * find no walk turns to its next front port, or leaves its lots to the next house of the block.
 * When nothing fits the build fails with the house, the door and the obstacle.
 */
import { rotateCardinal } from '../frontage/grid';
import { binding, groundLine } from '../support';
import type { SourceSpan } from '../../../project/source/contract';
import { hasValidExteriorPort, type WorldBlockIntent } from '../../../project/world/intent';
import type { WalkCell } from '../access';
import {
  solveFrontage,
  type Bounds2,
  type FootprintEnvelope,
  type FrontageInput,
  type FrontageResult,
  type LotBoundary,
  type QuarterTurn,
  type LotRequest,
  type WalkMemo,
} from '../frontage';
import { contactCells, type StandingLot } from './contact';
import { contentOf, surfaceOf } from './lookup';
import { gridWaterline } from './measure';
import {
  envelopeOf,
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
  type House,
  type PlacedStructure,
  type PlanSurface,
  type RegionalPack,
} from './types';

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
  readonly house: House;
  readonly shape: StructureShape;
  /** The ways to set the house to its street, in the order to try them. */
  readonly footprints: readonly FootprintEnvelope[];
  readonly foundation?: PlanSurface;
}

interface BlockState {
  readonly block: WorldBlockIntent<'place'>;
  readonly members: readonly Member[];
  /** Per member: the footprint in use, past the last for a house that fits no lot. */
  readonly port: number[];
}

export interface LotStats {
  frontageSolves: number;
  portChanges: number;
}

export interface LotPlan {
  readonly frontage: Extract<FrontageResult, { readonly ok: true }>;
  readonly structures: readonly PlacedStructure[];
  /** Under the eaves, from each footprint edge to its doorway. */
  readonly porches: readonly WalkCell[];
  readonly contacts: readonly ContactCell[];
  /** The shape of each house that may stand, by its pack id. */
  readonly houses: ReadonlyMap<string, House>;
}

interface LotContext {
  readonly input: FrontageInput;
  readonly ground: ZoneGround;
  readonly blocks: readonly WorldBlockIntent<'place'>[];
  readonly packs: readonly RegionalPack[];
  readonly spanOf: (symbol: string) => SourceSpan;
  readonly stats: LotStats;
}

/** A lot of one solve, with the block and member it was asked for. */
interface SitedLot extends StandingLot {
  readonly state: BlockState;
  /** The ports that get a walk. */
  readonly doors: readonly ShapePort[];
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
    if (walked && shape.ports.length === 0) {
      const message = `"${ref.id}" has no exterior port with a walk from its doorway outwards.`;
      throw new RegionalFailure({ code: 'world.no-front-port', message, span: block.span });
    }
    // Afloat, only the hull under the water asks for depth; the rest may overhang.
    const hull = block.support === 'water' ? gridWaterline(content.grid) : undefined;
    const waterline = hull?.draftTicks ? hull : undefined;
    const fronts = shape.ports.length > 0 ? shape.ports : [undefined];
    // The plinth is stated in blocks; the ground under it is read in half blocks.
    const plinth = (content.plinth ?? 0) * 2;
    const footprints = fronts.map((front) => envelopeOf(shape, front, walked, plinth, waterline));
    const house = { grid: content.grid, vines: content.vines };
    const foundation =
      content.foundation && surfaceOf(context.packs, content.foundation, block.span);
    return { packId: ref.id, house, shape, footprints, foundation };
  });
  return { block, members, port: members.map(() => 0) };
};

const fits = ({ members, port }: BlockState, member: number) =>
  port[member]! < members[member]!.footprints.length;

/** The house of a place: its turn in `use`, or the next one that still fits a lot. */
const memberAt = (state: BlockState, place: number) => {
  let member = place % state.members.length;
  while (!fits(state, member)) member = (member + 1) % state.members.length;
  return member;
};

const requestsOf = (state: BlockState): LotRequest[] =>
  Array.from({ length: state.block.count }, (_, place) => {
    const member = memberAt(state, place);
    const footprint = state.members[member]!.footprints[state.port[member]!]!;
    return {
      sourceId: requestId(state.block, place, footprint),
      front: state.block.front,
      side: state.block.side,
      support: state.block.support,
      count: 1,
      footprint,
    };
  });

/** Where cell (0, 0) of a turned structure stands when its footprint fills `box`. */
const originOf = (shape: StructureShape, rotation: QuarterTurn, box: Bounds2) => {
  const first = turnedCell(rotation, 0, 0);
  const last = turnedCell(rotation, shape.sizeX - 1, shape.sizeZ - 1);
  return { x: box.minX - Math.min(first.x, last.x), z: box.minZ - Math.min(first.z, last.z) };
};

export function lotId(seed: number, symbol: string, box: Bounds2, segment?: number) {
  const id = `lot:${seed}:${symbol}:${box.minX}:${box.minZ}`;
  return segment === undefined ? id : id + ':' + segment;
}

const siteLot = (
  { input: { seed }, ground: { grid } }: LotContext,
  state: BlockState,
  place: number,
  lot: LotBoundary,
): SitedLot => {
  const member = memberAt(state, place);
  const { shape, footprints, packId, foundation } = state.members[member]!;
  const { doors: asked, waterline } = footprints[state.port[member]!]!;
  const doors = asked.map((door) => shape.ports.find((port) => port.portId === door.portId)!);
  const box = lot.footprintBounds;
  const origin = { ...originOf(shape, lot.rotation, box), y: lot.padTick };
  const site = lotId(seed, state.block.symbol, box);
  const structure: PlacedStructure = {
    id: site,
    blockSymbol: state.block.symbol,
    packId,
    ordinal: place,
    binding: binding(
      box,
      rotateCardinal({ dx: 0, dz: 1 }, lot.rotation),
      [origin.y, origin.y],
      shape.maxTick,
      state.block.support,
      { x: 0, y: 1, z: 0 },
      shape.bearing.flatMap((cell) => {
        if (
          waterline &&
          (cell.x < waterline.minX ||
            cell.z < waterline.minZ ||
            cell.x >= waterline.minX + waterline.sizeX ||
            cell.z >= waterline.minZ + waterline.sizeZ)
        )
          return [];
        const { x, z } = worldCell({ origin, rotation: lot.rotation }, cell);
        const i = (z - grid.minZ) * grid.sizeX + x - grid.minX;
        // A shore pile bears on the wet side of the bank at the waterline.
        const level = grid.water[i] ? groundLine(grid, i) : origin.y;
        return [{ x, z, y: Math.floor((level - 1) / 2) }];
      }),
    ),
    origin,
    rotation: lot.rotation,
    footprint: box,
    lot: lot.bounds,
    frontPathId: lot.support === 'water' ? undefined : lot.frontPathId,
    bottomTick: origin.y + shape.minTick,
    topTick: origin.y + shape.maxTick,
    doors:
      lot.support === 'water'
        ? []
        : lot.doors.map(({ portId, threshold, outward, width, targetId }) => {
            const id = `${site}/${portId}`;
            return { id, threshold, outward, width, targetId };
          }),
  };
  return { state, doors, shape, lot, structure, foundation };
};

/**
 * No lot took the house of `error` because a door had no walk: the house turns to its next front
 * port. When no house of the block is left, and for every other failure, the build ends.
 */
const turnPort = (
  context: LotContext,
  states: readonly BlockState[],
  error: Extract<FrontageResult, { readonly ok: false }>['error'],
): void => {
  if (!error.door || !error.requestId) throw frontageFailure(context, error);
  const { symbol, place } = placeOf(error.requestId);
  const state = states.find((entry) => entry.block.symbol === symbol)!;
  const member = memberAt(state, place);
  state.port[member]! += 1;
  context.stats.portChanges += 1;
  if (!state.members.some((_, other) => fits(state, other))) {
    throw frontageFailure(context, error, state.members[member]!.packId);
  }
};

const shortfall = ({
  stand,
  asked,
  size,
  free,
  water,
  slope,
  taken,
}: NonNullable<Extract<FrontageResult, { readonly ok: false }>['error']['layout']>): string =>
  ` ${stand} of ${asked} houses stand. For a footprint of ${size[0]} by ${size[1]} the zone's places are barred by water (${water}), slope (${slope}) and streets and houses (${taken}); ${free} are free yet took no house. The search ended without a layout, which does not prove that none exists.`;

const frontageFailure = (
  context: LotContext,
  error: Extract<FrontageResult, { readonly ok: false }>['error'],
  house?: string,
): RegionalFailure => {
  const subject = error.requestId
    ? placeOf(error.requestId).symbol
    : (error.pathId ?? context.input.zone.id);
  const { constraint, required, available, layout, door } = error;
  const count =
    constraint === 'plaza_no_room'
      ? ` (needs a tolerance of ${required} blocks, has ${available})`
      : constraint === 'no_ground'
        ? ` (the houses take ${required} cells, the zone has ${available} free)`
        : ` (${available} of ${required} found)`;
  const room = required === undefined || layout ? '' : count;
  const searched = layout ? shortfall(layout) : '';
  const where = `Zone "${context.input.zone.id}" cannot be laid out at "${subject}"`;
  const by = door?.sourceId ? ` by ${door.sourceId}` : '';
  const walk =
    door && house
      ? ` The door ${door.portId} of "${house}" cannot be reached: ${door.reason}${by} at (${door.x}, ${door.z}) at tick ${door.y}.`
      : '';
  const message = `${where} with seed ${context.input.seed}: ${constraint}${room}.${walk}${searched}`;
  return new RegionalFailure({
    code: house ? 'world.unreachable-door' : `world.${error.code}`,
    message,
    span: context.spanOf(subject),
    ...(error.lotId ? { lotId: error.lotId } : {}),
    ...(house && door ? { portId: door.portId, obstacle: door } : {}),
  });
};

/** What the author hears of the houses that name a front and stand on an extension of it. */
export const extensionNotes = (
  blocks: readonly WorldBlockIntent<'place'>[],
  { extended = [] }: LotPlan['frontage'],
): string[] =>
  blocks.flatMap(({ symbol, front, count }) => {
    const off = extended.reduce(
      (sum, entry) => sum + (placeOf(entry.sourceId).symbol === symbol ? entry.count : 0),
      0,
    );
    if (off === 0) return [];
    return `${off} of ${count} houses of "${symbol}" stand on an extension of "${front}": what is written of it is full`;
  });

const porchesOf = (sites: readonly SitedLot[]): LotPlan['porches'] =>
  sites.flatMap((site) =>
    site.doors.flatMap((port) =>
      port.porch.map((at) => ({ ...worldCell(site.structure, at), y: site.structure.origin.y })),
    ),
  );

export const solveLotsAndDoors = (context: LotContext): LotPlan => {
  const states = [...context.blocks]
    .sort((left, right) => (left.symbol < right.symbol ? -1 : 1))
    .map((block) => memberOf(context, block));
  const walks: WalkMemo = new Map();
  for (;;) {
    context.stats.frontageSolves += 1;
    const frontage = solveFrontage(
      { ...context.input, placements: states.flatMap(requestsOf) },
      walks,
    );
    if (!frontage.ok) {
      turnPort(context, states, frontage.error);
      continue;
    }
    const sites = frontage.lots.map((lot) => {
      const { symbol, place } = placeOf(lot.sourceId);
      const state = states.find((entry) => entry.block.symbol === symbol)!;
      return siteLot(context, state, place, lot);
    });
    const contacts = contactCells(context.ground, sites, context.input.seed);
    const structures = sites.map((site) => site.structure);
    const members = states.flatMap((state) => state.members);
    const houses = new Map(members.map(({ packId, house }) => [packId, house]));
    return { frontage, structures, porches: porchesOf(sites), contacts, houses };
  }
};

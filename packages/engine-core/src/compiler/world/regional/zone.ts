/**
 * One zone, laid then dressed: ground, streets and lots with their doors, reservations and what the
 * world places; once the road lights of all zones stand, the edges of its streets and squares.
 * Zones are solved in symbol order and a later zone keeps off the cells of an earlier
 * one; only zones that overlap can influence each other. The symbol holds the zone name, so
 * renaming one of two overlapping zones may move houses.
 */
import { widthProfile } from '../frontage';
import type { WorldBlockIntent, WorldStreet } from '../../../project/world/intent';
import { zoneExtent } from '../../../project/world/intent/district';
import { CARDINAL_DIRS } from '../access';
import type { Bounds2, FrontageInput, PathInput, PlazaInput, StreetClass } from '../frontage';
import { resolveSites } from './sites';
import { contentOf } from './lookup';
import { groundCells } from './paving';
import { furnishZone } from './furnish';
import { extensionNotes, solveLotsAndDoors, type LotPlan, type LotStats } from './lots';
import { measureHull, turnHull, type Hull } from './measure';
import { populateZone } from './populate';
import { setCentres } from './centres';
import { quayOf } from './quay';
import { cutSteps, type Berth } from './stairs';
import { claimedBy, headroomOf, reserveZone } from './reserve';
import { objectItem, type PopulateItem } from './spots';
import type { Flyer } from './flights';
import { plazaView } from './startView';
import { sampleZone, type WorldTerrain, type ZoneGround } from './terrain';
import {
  RegionalFailure,
  type GroundCell,
  type RegionalInput,
  type RegionalPlan,
  type ZonePlan,
  type PlacedObject,
} from './types';

type Zone = WorldBlockIntent<'zone'>;

export interface ZoneStats extends LotStats {
  terrainTiles: number;
  largestZoneCells: number;
  skippedSpacings: number;
}

const zoneBounds = (terrain: WorldTerrain, zone: Zone): Bounds2 => {
  const host = terrain.spec.sources?.find((s) => s.preset.id === zone.on);
  const all = host
    ? { minX: host.minX, minZ: host.minZ, maxX: host.maxX - 1, maxZ: host.maxZ - 1 }
    : terrain.bounds;
  const [width, depth] = zoneExtent(zone.size, [all.maxX - all.minX + 1, all.maxZ - all.minZ + 1]);
  const world = zone.frame === 'world';
  const x = (zone.at?.[0] ?? 0) - (world ? terrain.offsetX : -(host?.x ?? 0));
  const z = (zone.at?.[1] ?? 0) - (world ? terrain.offsetZ : -(host?.z ?? 0));
  const left = x - Math.floor(width / 2);
  const top = z - Math.floor(depth / 2);
  const bounds = {
    minX: Math.max(all.minX, left),
    minZ: Math.max(all.minZ, top),
    maxX: Math.min(all.maxX, left + width - 1),
    maxZ: Math.min(all.maxZ, top + depth - 1),
  };
  if (bounds.minX > bounds.maxX || bounds.minZ > bounds.maxZ) {
    const message = `Zone "${zone.name}" lies outside the terrain.`;
    throw new RegionalFailure({ code: 'world.zone-outside', message, span: zone.span });
  }
  return bounds;
};

/** The ground as frontage may use it: what earlier zones hold is neither land nor water. */
const keepOff = (ground: ZoneGround, earlier: readonly ZonePlan[]): ZoneGround['grid'] => {
  const { minX, minZ, sizeX, sizeZ } = ground.grid;
  const usable = Uint8Array.from(ground.grid.usable);
  const water = Uint8Array.from(ground.grid.water);
  for (const box of claimedBy(earlier)) {
    const lastZ = Math.min(box.maxZ, minZ + sizeZ - 1);
    const lastX = Math.min(box.maxX, minX + sizeX - 1);
    for (let z = Math.max(box.minZ, minZ); z <= lastZ; z += 1) {
      for (let x = Math.max(box.minX, minX); x <= lastX; x += 1) {
        usable[(z - minZ) * sizeX + (x - minX)] = 0;
        water[(z - minZ) * sizeX + (x - minX)] = 0;
      }
    }
  }
  return { ...ground.grid, usable, water };
};

/** The quay a street builds. A shore steeper than what the terrain lets build on stays. */
const waterfrontOf = (steep: number, { waterfront }: WorldStreet) => {
  if (!waterfront) return {};
  return { waterfront: { reach: waterfront.reach, steep } };
};

/** What berths at the quays: the floating and shore things set along a street that states stairs. */
const berthsOf = (
  input: RegionalInput,
  paths: readonly WorldBlockIntent<'path'>[],
  items: readonly PopulateItem[],
  placed: readonly PlacedObject[],
): Berth[] =>
  items.flatMap(({ block, support }) => {
    const path = support !== 'land' && paths.find((entry) => entry.symbol === block.along);
    if (!path) return [];
    const { waterfront } = contentOf(input.packs, path.street, 'street', path.span);
    if (!waterfront?.steps) return [];
    const own = placed.filter((object) => object.blockSymbol === block.symbol);
    const { steps: width } = waterfront;
    return own.map(({ footprint }) => ({ pathId: path.symbol, footprint, width }));
  });

/** A path's street class, as far as the street solver reads it. */
const streetClass = (
  input: RegionalInput,
  path: WorldBlockIntent<'path'>,
  steep: number,
): StreetClass => {
  const street = contentOf(input.packs, path.street, 'street', path.span);
  const { sidewalk, junction_square: hub } = street;
  return {
    profile: widthProfile(street.profile ?? street.width!),
    bend: street.bend,
    grade: street.grade,
    flight: street.steps.flight,
    landing: street.steps.landing,
    setback: street.setback,
    shoreLimit: street.shore_limit,
    shoreWish: street.shore_wish,
    ...waterfrontOf(steep, street),
    turnCost: street.turn_cost,
    span: path.pier ? street.span : 0,
    crossingEvery: street.crossing_every,
    curb: sidewalk?.curb ? 1 : 0,
    shoulder: street.shoulder?.width ?? 0,
    sidewalk: sidewalk?.width ?? 0,
    verge: street.verge?.width ?? 0,
    end: street.end.size,
    ...(hub ? { junction: { size: hub.size, rank: hub.rank, arms: hub.arms } } : {}),
  };
};

const plazaInput = (
  terrain: WorldTerrain,
  zone: Zone,
  bounds: Bounds2,
  plaza: WorldBlockIntent<'plaza'>,
): PlazaInput => {
  const { symbol: id, size, links, tolerance } = plaza;
  const input = { id, size, links, tolerance };
  if (!plaza.at) return input;
  let x = plaza.at[0];
  let z = plaza.at[1];
  if (plaza.frame === 'zone') {
    x += zone.at ? (bounds.minX + bounds.maxX + 1) >> 1 : 0;
    z += zone.at ? (bounds.minZ + bounds.maxZ + 1) >> 1 : 0;
  } else if (plaza.frame === 'world') {
    x -= terrain.offsetX;
    z -= terrain.offsetZ;
  }
  return { ...input, center: { x, z } };
};

const populateItem = (input: RegionalInput, block: WorldBlockIntent<'populate'>): PopulateItem => {
  const { source, item: resolved } = objectItem(input, block, block.support);
  const flightTicks = block.use.flightClearanceTicks;
  const item = { ...resolved, flightTicks };
  // On the shore, what reaches a block under its ground line is built out over the water.
  const spans = block.support === 'shore' && item.size.draftTicks >= 2;
  if (!source || flightTicks !== undefined || (block.support !== 'water' && !spans)) return item;
  const hull: Hull | string = measureHull(source, input.intent.block / 1000);
  if (typeof hull === 'string') {
    const message = `"${block.name}" cannot stand on water: ${hull}.`;
    throw new RegionalFailure({ code: 'world.unfit-hull', message, span: block.span });
  }
  return { ...item, hulls: CARDINAL_DIRS.map((facing) => turnHull(hull, facing)) };
};

/** The box of the lots, or of the streets where nothing stands; a flock keeps over it. */
const builtBox = (cells: readonly GroundCell[], lots: LotPlan): Bounds2 | null => {
  const boxes = lots.structures.length
    ? lots.structures.map((structure) => structure.lot)
    : cells.map(({ x, z }) => ({ minX: x, minZ: z, maxX: x, maxZ: z }));
  if (boxes.length === 0) return null;
  return boxes.reduce((all, box) => ({
    minX: Math.min(all.minX, box.minX),
    minZ: Math.min(all.minZ, box.minZ),
    maxX: Math.max(all.maxX, box.maxX),
    maxZ: Math.max(all.maxZ, box.maxZ),
  }));
};

const EMPTY: LotPlan = {
  frontage: {
    ok: true,
    publicCells: [],
    sides: [],
    squares: [],
    edges: [],
    lots: [],
    walk: [],
    rootCell: { x: 0, z: 0, y: 0 },
    effort: { routes: 0, expansions: 0, stretches: 0 },
  },
  structures: [],
  porches: [],
  contacts: [],
  houses: new Map(),
};

export interface LaidZone {
  /** Without what its edges set, which `dressZone` adds. */
  readonly zone: ZonePlan;
  readonly dressing: Parameters<typeof furnishZone>[0];
  /** Solved after every zone, over all of them. */
  readonly flyers: readonly Flyer[];
  readonly warnings: RegionalPlan['warnings'];
}

const warningsOf = (
  { intent }: RegionalInput,
  found: readonly (readonly [string, string])[],
): RegionalPlan['warnings'] =>
  found.map(([code, message]) => ({
    severity: 'warning' as const,
    code,
    file: intent.sourcePath,
    message,
  }));

export const layZone = (
  input: RegionalInput,
  terrain: WorldTerrain,
  zone: Zone,
  earlier: readonly ZonePlan[],
  stats: ZoneStats,
): LaidZone => {
  const { intent, packs } = input;
  const mine = <T extends { readonly in: string }>(blocks: readonly T[]) =>
    blocks.filter((block) => block.in === zone.symbol);
  const bounds = zoneBounds(terrain, zone);
  const steep =
    terrain.spec.sources?.find((s) => s.preset.id === zone.on)?.preset.maxBuildSlopeTicks ??
    terrain.spec.maxBuildSlopeTicks;
  const ground = sampleZone(terrain, bounds);
  stats.terrainTiles += ground.tiles;
  stats.largestZoneCells = Math.max(stats.largestZoneCells, ground.grid.usable.length);
  const paths = mine(intent.paths).map((path): PathInput => {
    const { symbol: id, rank, from, to, links } = path;
    return { id, rank, street: streetClass(input, path, steep), from, to, links };
  });
  const plazas = mine(intent.plazas).map((plaza) => plazaInput(terrain, zone, bounds, plaza));
  const requests = mine(intent.places);
  const places = requests.filter((p) => !p.at && !p.join);
  const frontageInput: FrontageInput = {
    seed: intent.seed,
    tileBlocks: terrain.tileBlocks,
    maxCutFill: steep,
    walkWidth: zone.walk_width,
    zone: {
      id: zone.symbol,
      scale: zone.scale,
      cover: contentOf(packs, zone.density, 'curve', zone.span),
      loops: zone.loops ?? 0,
      civic: zone.civic,
    },
    grid: keepOff(ground, earlier),
    paths,
    plazas,
  };
  const named = [...intent.paths, ...intent.plazas, ...places];
  const spanOf = (symbol: string) =>
    named.find((block) => block.symbol === symbol)?.span ?? zone.span;
  const empty = paths.length + plazas.length + places.length === 0;
  const planned = empty
    ? EMPTY
    : solveLotsAndDoors({
        input: frontageInput,
        ground,
        blocks: places,
        packs,
        spanOf,
        stats,
      });
  const lots = resolveSites(
    input,
    requests.filter((p) => p.at || p.join),
    ground,
    earlier,
    planned,
  );
  const targets = new Set([...paths, ...plazas].map((block) => block.id));
  const items = intent.populates
    .filter((block) => block.in === zone.symbol || targets.has(block.along ?? ''))
    .map((block) => populateItem(input, block));
  const streets = { paths: mine(intent.paths), plazas: mine(intent.plazas) };
  const built = quayOf(
    ground,
    lots.frontage,
    new Map(paths.map((path) => [path.id, path.street.waterfront])),
  );
  const headroom = headroomOf(input, streets.paths, lots, built.cells);
  const reserved = reserveZone(ground, lots, earlier, built.cells, headroom);
  const context = { seed: intent.seed, reserved, publicCells: lots.frontage.publicCells };
  const dressing = { input, lots, ...streets, span: zone.span };
  const centres = setCentres(dressing, reserved);
  const walking = items.filter((item) => item.flightTicks === undefined);
  const { objects: placed, skippedSpacings } = populateZone(context, walking);
  stats.skippedSpacings += skippedSpacings;
  const quay = cutSteps(built, reserved, berthsOf(input, streets.paths, walking, placed));
  const objects = [...centres.objects, ...placed];
  const cells = groundCells(input, zone, streets, lots, quay);
  const over = builtBox(cells, lots) ?? bounds;
  const flyers = items
    .filter((item) => item.flightTicks !== undefined)
    .map((item) => ({ item, zoneId: zone.symbol, bounds: over }));
  const structures = lots.structures;
  const { contacts } = lots;
  // Blocks come in name order; the first plaza is the first in the source.
  const [first] = [...streets.plazas].sort((a, b) => a.span.start.offset - b.span.start.offset);
  const order = streets.paths.map((path) => path.symbol);
  const view = first && plazaView(lots.frontage.publicCells, structures, first.symbol, order);
  const solved = {
    id: zone.symbol,
    bounds,
    ground: cells,
    headroom,
    contacts,
    structures,
    objects,
    kit: centres.kit,
  };
  return {
    zone: { ...solved, ...(view && { view }) },
    dressing: { ...dressing, reserved, quay },
    flyers,
    warnings: warningsOf(input, [
      ...extensionNotes(places, lots.frontage).map(
        (message) => ['place.front_extended', message] as const,
      ),
      ...centres.blocked.map((message) => ['square.centre_blocked', message] as const),
    ]),
  };
};

/** Adds what the edges of a zone set, round the `others` that stand meanwhile. */
export const dressZone = (
  input: RegionalInput,
  { zone, dressing }: LaidZone,
  others: readonly ZonePlan[],
) => {
  dressing.reserved.join(others);
  const { objects, kit, blocked } = furnishZone(dressing);
  return {
    zone: { ...zone, objects: [...zone.objects, ...objects], kit: new Map([...zone.kit, ...kit]) },
    warnings: warningsOf(
      input,
      blocked.map((message) => ['edge.station_blocked', message] as const),
    ),
  };
};

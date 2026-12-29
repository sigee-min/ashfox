/**
 * Lot placement along the streets. Frontage cells are tried in order of network distance, so
 * houses stand next to each other round the squares and outer ground stays free. A land lot is its
 * footprint and the walks to its doors, set back from the bands of its street by a distance of the
 * class, one build-to line for each side of a street; the density curve says how much of the
 * frontage beside it stays open. There are no yards. A shore or water lot is its whole footprint,
 * wet part included, and on a shore the walks to it. Footprints receive a level pad at the lower
 * median tick within maxCutFill. A lot is taken only when every door has its walk to the frontage
 * of the lot (see `doors.ts`); a walk climbs at most one tick in each of its steps.
 * A shore or water lot keeps >= 1 free cell between its footprint and placed footprints.
 * Shore: across a bank, door and approach dry, pad above the water.
 * Water: on level water at most BANK_REACH (4 cells, one gangway) straight off dry ground.
 * A `waterline` hull needs water as deep as its draft; afloat, the rest only overhangs.
 */
import {
  CARDINALS,
  compareText,
  coverAt,
  crossOffsets,
  fail,
  forEachStreetCell,
  gridIndex,
  inGrid,
  isCardinal,
  isLandCell,
  lowerMedianBuf,
  rotateCardinal,
  rotationForTargetNormal,
  sideOf,
  stableId,
  turnedPart,
} from './grid';
import type { HeldWalks, ReservationEntry } from '../access';
import type { Assembly } from './assemble';
import { walkDoors, type PlacedDoor, type Walked, type WalkSite, type WalkMemo } from './doors';
import type { Network } from './network';
import { groundPatch, groundLine } from '../support';
import { toWater } from './waterfront';
import type {
  Bounds2,
  Cardinal,
  Cell2,
  DoorBlock,
  FootprintEnvelope,
  FrontageError,
  FrontageErrorCode,
  FrontageInput,
  LotRequest,
  LotSupport,
  PublicCell,
  QuarterTurn,
  StreetClass,
  StreetLot,
  UsableGrid,
  WalkCell,
  WaterLot,
} from './types';

const BANK_REACH = 4;
const OCC = { free: 0, public: 1, shoulder: 2, lot: 3, footprint: 4 } as const;
type Terrain = 'dry' | 'wet' | 'any' | 'free'; // free: whatever ground or water, unreserved
const TERRAIN: Record<LotSupport, Terrain> = { land: 'dry', shore: 'any', water: 'wet' };
const R_OVERLAP = 0;
const R_SLOPE = 1;
const R_UNEVEN = 2;
const R_UNUSABLE = 3;
const R_BANK = 4; // no spot at all, off the bank or inside a bend; never outvotes another reason
const R_DOOR = 5; // a door has no walk to the frontage of the lot
const WITH_GAP = 8; // added to a known failure that was seen with a gap asked
const REASONS: readonly { code: FrontageErrorCode; constraint: string }[] = [
  { code: 'unsatisfied_lot', constraint: 'no_non_overlapping_lot' },
  { code: 'slope', constraint: 'approach_slope_exceeded' },
  { code: 'slope', constraint: 'uneven_footprint' },
  { code: 'unsatisfied_lot', constraint: 'no_usable_frontage' },
  { code: 'no_frontage', constraint: 'no_shore_frontage' },
  { code: 'unsatisfied_lot', constraint: 'door_unreachable' },
];

/** A way off a frontage cell of `owner` (path or plaza), or off a bank into water, ownerless. */
interface Slot {
  readonly anchor: WalkCell & { readonly id?: string; readonly networkDistance?: number };
  readonly owner?: string;
  readonly dir: Cardinal;
  /** The class whose bands and setback lie between the anchor and a house. */
  readonly street?: StreetClass;
}
/** A land or shore lot as it is taken; its doors and interval are read off the finished streets. */
export type TakenLot = Omit<StreetLot, 'interval' | 'doors'> & {
  readonly walked: readonly Walked[];
  /** The street or square cells in front of the footprint, column by column. */
  readonly front: readonly PublicCell[];
};
export type SolvedLot = TakenLot | WaterLot;
type Candidate =
  | Omit<TakenLot, 'id' | 'sourceId' | 'frontageId' | 'frontPathId'>
  | Omit<WaterLot, 'id' | 'sourceId'>;
interface ShapeTrials {
  readonly seats: ReadonlyMap<Cardinal, ReturnType<typeof seatOf>>;
  readonly failed: Map<Slot, number>;
}
interface LotCtx {
  readonly g: UsableGrid;
  readonly occ: Uint8Array;
  readonly maxCutFill: number;
  readonly walks: WalkSite;
  readonly publicMap: Assembly['publicMap'];
  /** Per shape, slots whose base did not fit: ground only fills up, so they never fit later. */
  readonly trials: Map<string, ShapeTrials>;
  readonly doorLog: DoorLog;
}
type Res<T> = { ok: true; v: T } | { ok: false; r: number };

const onLand = ({ support = 'land' }: LotRequest): boolean => support === 'land';
const shapeKey = ({ footprint, support }: LotRequest): string =>
  JSON.stringify([footprint, support]);

/** What the doors of each shape came to, over every network tried. */
export interface DoorLog {
  /** The first door that no walk reached. */
  readonly blocked: Map<string, DoorBlock>;
  /** The shapes that got a lot: their doors can be walked, so what else fails them is room. */
  readonly housed: Set<string>;
  readonly walks: WalkMemo;
  readonly seats: Map<string, ShapeTrials['seats']>;
}

/** The door that keeps the house of `req` off every lot; none once one house of its shape stood. */
export const doorOf = ({ blocked, housed }: DoorLog, req: LotRequest): DoorBlock | undefined => {
  const shape = shapeKey(req);
  return housed.has(shape) ? undefined : blocked.get(shape);
};
/**
 * The cells a footprint is moved back from its street, the first to try first: the same for all
 * that face one way, so the facades of one side of a street stand in line. No name takes part.
 */
const reaches = (
  ctx: LotCtx,
  seed: number,
  slot: Slot,
  req: LotRequest,
  seat: ReturnType<typeof seatOf>,
): number[] => {
  if (req.support === 'water') return [0];
  const covered = coveredBy(ctx, slot, seat);
  if (covered === null) return [];
  const { dir, street } = slot;
  const [least, most] = street?.setback ?? [0, 0];
  const count = most - least + 1;
  const first = ((seed ^ Math.imul(dir.dx + 2 * dir.dz + 3, 19349663)) >>> 0) % count;
  const step = req.footprint.doors.length ? 1 : 0;
  const out: number[] = [];
  for (let i = 0; i < count; i += 1)
    out.push(Math.max(covered + least + ((first + i) % count), step));
  return out;
};
const isMarked = (g: UsableGrid, mask: Uint8Array, x: number, z: number): boolean =>
  inGrid(g, x, z) && mask[gridIndex(g, x, z)]! !== 0;
const within = (b: Bounds2, x: number, z: number): boolean =>
  x >= b.minX && x <= b.maxX && z >= b.minZ && z <= b.maxZ;
const stepAt = (a: WalkCell, d: Cardinal, k: number, t: number): [number, number] => [
  a.x + d.dx * k - d.dz * t,
  a.z + d.dz * k + d.dx * t,
];

const fillBox = (b: Bounds2, g: UsableGrid, occ: Uint8Array, val: number): void => {
  for (let z = b.minZ; z <= b.maxZ; z += 1) {
    for (let i = gridIndex(g, b.minX, z), x = b.minX; x <= b.maxX; x += 1, i += 1) occ[i] = val;
  }
};

/** -1 when the cell is unreserved and its ground is what `on` asks for. */
const checkCell = (ctx: LotCtx, x: number, z: number, allowSh: boolean, on: Terrain): number => {
  if (!inGrid(ctx.g, x, z)) return R_UNUSABLE;
  const i = gridIndex(ctx.g, x, z);
  const v = ctx.occ[i]!;
  if (v !== OCC.free && !(v === OCC.shoulder && allowSh)) return R_OVERLAP;
  const land = on === 'free' || (on !== 'wet' && isLandCell(ctx.g, i));
  const fits = ctx.g.water[i] !== 0 ? on !== 'dry' : land;
  return fits ? -1 : R_UNUSABLE;
};
const isBand = (ctx: LotCtx, x: number, z: number): boolean =>
  inGrid(ctx.g, x, z) && ctx.occ[gridIndex(ctx.g, x, z)] === OCC.shoulder;

const hasFpGap = (ctx: LotCtx, fp: Bounds2): boolean => {
  const x0 = Math.max(ctx.g.minX, fp.minX - 1);
  const x1 = Math.min(ctx.g.minX + ctx.g.sizeX - 1, fp.maxX + 1);
  const z0 = Math.max(ctx.g.minZ, fp.minZ - 1);
  const z1 = Math.min(ctx.g.minZ + ctx.g.sizeZ - 1, fp.maxZ + 1);
  for (let z = z0; z <= z1; z += 1) {
    for (let i = gridIndex(ctx.g, x0, z), x = x0; x <= x1; x += 1, i += 1) {
      if (ctx.occ[i] === OCC.footprint) return false;
    }
  }
  return true;
};

const validateReq = (req: LotRequest, seed: number): FrontageError | null => {
  const fp = req.footprint;
  const ids = { lotId: `lot:${seed}:${req.sourceId}:0`, requestId: req.sourceId };
  if (!Number.isInteger(req.count) || req.count < 1) {
    return fail('invalid_input', 'invalid_count', ids).error;
  }
  const hull = fp.waterline;
  const sizes = [fp.sizeX, fp.sizeZ, hull?.sizeX ?? 1, hull?.sizeZ ?? 1];
  sizes.push(...fp.doors.map((door) => door.width));
  const offsets = hull ? [hull.minX, hull.minZ, hull.draftTicks] : [];
  offsets.push(fp.plinth, ...fp.doors.flatMap((door) => [door.x, door.z]));
  const ok =
    sizes.every((v) => Number.isInteger(v) && v > 0) &&
    offsets.every((v) => Number.isInteger(v) && v >= 0) &&
    (!hull || (hull.minX + hull.sizeX <= fp.sizeX && hull.minZ + hull.sizeZ <= fp.sizeZ)) &&
    [fp.face, hull?.bankSide ?? fp.face, ...fp.doors.map((door) => door.outward)].every(isCardinal);
  return ok ? null : fail('invalid_input', 'invalid_footprint', ids).error;
};

const checkRect = (ctx: LotCtx, b: Bounds2, on: Terrain, skip?: Bounds2): number => {
  for (let z = b.minZ; z <= b.maxZ; z += 1) {
    for (let x = b.minX; x <= b.maxX; x += 1) {
      if (skip && x >= skip.minX && x <= skip.maxX && z >= skip.minZ && z <= skip.maxZ) continue;
      const r = checkCell(ctx, x, z, true, on);
      if (r >= 0) return r;
    }
  }
  return -1;
};

/** Every line away from the street is dry, then wet to the back; one dry block holds the door. */
const acrossBank = (
  wet: (d: number, t: number) => boolean,
  depth: number,
  lines: readonly number[],
  door: { readonly lo: number; readonly hi: number },
): boolean => {
  let blocks = 0;
  let was = false;
  const stands = lines.every((t) => {
    let first = 0;
    while (first < depth && !wet(first, t)) first += 1;
    for (let d = first; d < depth; d += 1) if (!wet(d, t)) return false;
    blocks += first > 0 && !was ? 1 : 0;
    was = first > 0;
    return first < depth && (first > 0 || t < door.lo || t > door.hi);
  });
  return stands && blocks === 1;
};

/** The water or ground level of a footprint cell, once it is free and fits where it lies. */
const cellUnder = (
  ctx: LotCtx,
  { support = 'land', footprint }: LotRequest,
  hull: Bounds2 | undefined,
  [x, z]: [number, number],
): Res<{ wet: boolean; over: boolean; level: number }> => {
  const held = hull !== undefined && within(hull, x, z);
  const over = support === 'water' && hull !== undefined && !held;
  const r = checkCell(ctx, x, z, false, held ? 'wet' : over ? 'free' : TERRAIN[support]);
  if (r >= 0) return { ok: false, r };
  const i = gridIndex(ctx.g, x, z);
  const wet = ctx.g.water[i] !== 0;
  const level = groundPatch(
    ctx.g,
    i,
    held ? 'water' : over ? 'shore' : support,
    undefined,
    footprint.heightTicks,
    held ? footprint.waterline!.draftTicks : 0,
  );
  if (level === null) return { ok: false, r: R_UNUSABLE };
  return { ok: true, v: { wet, over, level } };
};

/** The tick of the level pad, once every cell under the footprint is free and fits the support. */
const padUnder = (
  ctx: LotCtx,
  req: LotRequest,
  cell: (d: number, t: number) => [number, number],
  depth: number,
  lines: readonly number[],
  { hull, quay }: { readonly hull?: Bounds2; readonly quay?: number },
): Res<number> => {
  const {
    support,
    footprint: { plinth },
  } = req;
  const water = support === 'water';
  const ticks: number[] = [];
  const surfaces: number[] = [];
  let overhung = -Infinity; // the highest ground or water under an overhang
  for (let d = 0; d < depth; d += 1) {
    for (const t of lines) {
      const under = cellUnder(ctx, req, hull, cell(d, t));
      if (!under.ok) return under;
      const { wet, over, level } = under.v;
      if (over) overhung = Math.max(overhung, level);
      else (wet ? surfaces : ticks).push(level);
    }
  }
  const top = Math.max(...surfaces);
  // On land the pad is the level of a quay, else the middle of the ground, as far as the plinth
  // reaches both ways.
  const middle = () => {
    const [low, high] = [Math.max(...ticks) - plinth, Math.min(...ticks) + plinth];
    return Math.min(high, Math.max(low, lowerMedianBuf(ticks, ticks.length)));
  };
  const padTick = water
    ? top
    : support === 'shore'
      ? Math.max(groundPatch(ctx.g, gridIndex(ctx.g, ...cell(0, 0)), 'land')!, top + 1)
      : (quay ?? middle());
  const rough = ticks.some((ty) => Math.abs(ty - padTick) > plinth);
  const tilted = water && (overhung > top || surfaces.some((ty) => ty !== top));
  if (rough || tilted) return { ok: false, r: R_UNEVEN };
  return { ok: true, v: padTick };
};

/** Where the middle of the first door lies along the side that faces the street, off its centre. */
const entryOffset = ({ sizeX, sizeZ, doors: [door] }: FootprintEnvelope): number => {
  if (!door) return 0;
  const { x, z, outward, width } = door;
  const lane = Math.floor(width / 2);
  const along = { x: outward.dz, z: -outward.dx };
  const span = along.x !== 0 ? sizeX : sizeZ;
  const first = along.x < 0 ? 1 - sizeX : along.z < 0 ? 1 - sizeZ : 0;
  const index = along.x * (x - outward.dz * lane) + along.z * (z + outward.dx * lane) - first;
  return index - Math.floor((span - 1) / 2);
};

/** How a footprint sits at a slot: its turn, its depth away and its lines across. */
const seatOf = ({ footprint: fp, support }: LotRequest, dir: Cardinal) => {
  // A lot afloat that names the side for the bank has no door to line up.
  const side = support === 'water' ? fp.waterline?.bankSide : undefined;
  const rotation = rotationForTargetNormal(side ?? fp.face, rotateCardinal(dir, 2));
  const deepX = (dir.dx !== 0) !== ((rotation & 1) === 1);
  const depth = deepX ? fp.sizeX : fp.sizeZ;
  const span = deepX ? fp.sizeZ : fp.sizeX;
  const loSpan = -Math.floor((span - 1) / 2) - (side ? 0 : entryOffset(fp));
  const door = crossOffsets(fp.doors[0]?.width ?? 1);
  const framed = side !== undefined || (loSpan <= door.lo && loSpan + span - 1 >= door.hi);
  const lines = Array.from({ length: span }, (_, k) => loSpan + k);
  const pads = new Map<number, Res<number>>();
  return { rotation, depth, span, loSpan, door, framed, lines, pads };
};

/** The doors of a footprint turned by `rotation` to fill `at`, their pad at `padTick`. */
const placedDoors = (
  fp: FootprintEnvelope,
  rotation: QuarterTurn,
  at: Bounds2,
  padTick: number,
): PlacedDoor[] =>
  fp.doors.map(({ portId, x, z, y, outward, width, headroomTicks, swings }) => {
    const cell = turnedPart(fp, { minX: x, minZ: z, sizeX: 1, sizeZ: 1 }, rotation, at);
    const threshold = { x: cell.minX, z: cell.minZ, y: padTick + y };
    const turned = rotateCardinal(outward, rotation);
    return { portId, threshold, outward: turned, width, headroomTicks, swings };
  });

/** Water beside the lot that stands higher than its level ground. */
const flooded = ({ g }: LotCtx, b: Bounds2, padTick: number): boolean => {
  for (let z = b.minZ - 1; z <= b.maxZ + 1; z += 1) {
    for (let x = b.minX - 1; x <= b.maxX + 1; x += 1) {
      if (!inGrid(g, x, z)) continue;
      const i = gridIndex(g, x, z);
      if (g.water[i] !== 0 && groundLine(g, i) > padTick) return true;
    }
  }
  return false;
};

/**
 * The cells of `owner` in front of the columns `lines` of a footprint: in each column the first
 * public cell on the way back to the street, when it is one of the owner's.
 */
const frontOf = (
  ctx: LotCtx,
  cell: (d: number, t: number) => [number, number],
  lines: readonly number[],
  reach: number,
  owner: string,
): PublicCell[] => {
  const front: PublicCell[] = [];
  for (const t of lines) {
    for (let d = 1; d <= reach + lines.length; d += 1) {
      const [x, z] = cell(-d, t);
      if (!inGrid(ctx.g, x, z)) break;
      const found = ctx.publicMap.get(gridIndex(ctx.g, x, z));
      if (!found) continue;
      if (found.routeIds.includes(owner) && found.surface !== 'bridge') front.push(found);
      break;
    }
  }
  return front;
};

/** Whether the frontage keeps one line: a street that bends or slants in front of it does not. */
const straight = (front: readonly PublicCell[], { dx, dz }: Cardinal): boolean =>
  new Set(front.map((c) => c.x * dx + c.z * dz)).size <= 1;

/** The lot with the walks of its doors, or why a door has none. */
const walkLot = (
  ctx: LotCtx,
  req: LotRequest,
  seat: ReturnType<typeof seatOf>,
  front: readonly PublicCell[],
  fpB: Bounds2,
  padTick: number,
) => {
  const doors = placedDoors(req.footprint, seat.rotation, fpB, padTick);
  if (doors.length === 0) return undefined;
  const site = { ...ctx.walks, maxCutFill: Math.max(ctx.walks.maxCutFill, req.footprint.plinth) };
  const shape = shapeKey(req);
  const needBlock = !ctx.doorLog.blocked.has(shape);
  const walks = walkDoors(site, req.sourceId, doors, front, fpB, needBlock);
  if (needBlock && !walks.ok && walks.block) ctx.doorLog.blocked.set(shape, walks.block);
  return walks;
};

/**
 * How far the street and its bands bulge across the front, before any setback. A front follows that
 * edge no further than the widest setback of the class; null where it runs further into the ground.
 */
const coveredBy = (
  ctx: LotCtx,
  slot: Slot,
  { span, loSpan }: ReturnType<typeof seatOf>,
): number | null => {
  const { street } = slot;
  const bands = street ? sideOf(street) : 0;
  const limit = bands + (street?.setback[1] ?? 0);
  let covered = bands;
  for (let t = loSpan; t < loSpan + span; t += 1) {
    let d = 1;
    for (; d <= limit + 1; d += 1) {
      const [x, z] = stepAt(slot.anchor, slot.dir, d, t);
      if (!inGrid(ctx.g, x, z)) break;
      const v = ctx.occ[gridIndex(ctx.g, x, z)];
      if (v !== OCC.public && v !== OCC.shoulder) break;
    }
    covered = Math.max(covered, d - 1);
  }
  return covered > limit ? null : covered;
};

/** The level of the quay a house on land stands on: that of its way, where water lies beyond it. */
const quayAt = (ctx: LotCtx, { anchor, dir, street }: Slot, req: LotRequest) => {
  if (!street?.waterfront || req.support === 'water' || req.support === 'shore') return undefined;
  const isWay = (x: number, z: number) => {
    const at = ctx.occ[gridIndex(ctx.g, x, z)];
    return at === OCC.public || at === OCC.shoulder;
  };
  const line = toWater(ctx.g, anchor, dir, street.waterfront, isWay);
  return line ? anchor.y : undefined;
};

/** The footprint `reach` cells off a slot's frontage, with the tick of its level pad. */
const padAt = (
  ctx: LotCtx,
  slot: Slot,
  req: LotRequest,
  seat: ReturnType<typeof seatOf>,
  reach: number,
) => {
  const fp = req.footprint;
  const { rotation, depth, span, loSpan, door, framed, lines } = seat;
  const [ex, ez] = stepAt(slot.anchor, slot.dir, reach + 1, 0);
  const entry = { x: ex, z: ez, y: 0 };
  const cell = (d: number, t: number) => stepAt(entry, slot.dir, d, t);
  const wet = (d: number, t: number) => isMarked(ctx.g, ctx.g.water, ...cell(d, t));
  if (req.support === 'shore' && !acrossBank(wet, depth, lines, door))
    return { ok: false, r: R_BANK } as const;
  if (!framed) return { ok: false, r: R_UNUSABLE } as const;
  const near = stepAt(entry, slot.dir, 0, loSpan);
  const far = stepAt(entry, slot.dir, depth - 1, loSpan + span - 1);
  const fpB: Bounds2 = {
    minX: Math.min(near[0], far[0]),
    minZ: Math.min(near[1], far[1]),
    maxX: Math.max(near[0], far[0]),
    maxZ: Math.max(near[1], far[1]),
  };
  const part = onLand(req) ? undefined : fp.waterline;
  const hull = part && turnedPart(fp, part, rotation, fpB);
  // Only a fully sampled dry footprint has an invariant terrain result. A
  // waterfront pad can take its height from the current quay instead.
  const dry = onLand(req) && !slot.street?.waterfront;
  const key = gridIndex(ctx.g, ex, ez);
  let pad = dry && inGrid(ctx.g, ex, ez) ? seat.pads.get(key) : undefined;
  if (pad) {
    for (let z = fpB.minZ; z <= fpB.maxZ; z += 1) {
      const start = gridIndex(ctx.g, fpB.minX, z);
      for (let i = start; i <= start + fpB.maxX - fpB.minX; i += 1)
        if (ctx.occ[i] !== OCC.free) return { ok: false, r: R_OVERLAP } as const;
    }
  } else {
    pad = padUnder(ctx, req, cell, depth, lines, { hull, quay: quayAt(ctx, slot, req) });
    if (dry && (pad.ok || pad.r === R_UNEVEN)) seat.pads.set(key, pad);
  }
  if (!pad.ok) return pad;
  return {
    ok: true,
    v: { lines, entry: { ...entry, y: pad.v }, cell, fpB, padTick: pad.v },
  } as const;
};

/** The footprint with the walk cells outside the street's bands, which stay the street's. */
const lotBounds = (ctx: LotCtx, footprint: Bounds2, walk: readonly Cell2[]): Bounds2 => {
  const bounds = { ...footprint };
  for (const { x, z } of walk) {
    const i = gridIndex(ctx.g, x, z);
    if (isBand(ctx, x, z) || ctx.occ[i] === OCC.public) continue;
    bounds.minX = Math.min(bounds.minX, x);
    bounds.maxX = Math.max(bounds.maxX, x);
    bounds.minZ = Math.min(bounds.minZ, z);
    bounds.maxZ = Math.max(bounds.maxZ, z);
  }
  return bounds;
};

const buildBase = (
  ctx: LotCtx,
  slot: Slot,
  req: LotRequest,
  { needGap, bent }: { readonly needGap: boolean; readonly bent: boolean },
  seat: ReturnType<typeof seatOf>,
  reach: number,
):
  | Res<
      Candidate & {
        readonly added?: readonly (readonly [number, ReservationEntry])[];
      }
    >
  /** The slot holds a house only across a bend: it waits until the straight ones are taken. */
  | { ok: false; r: typeof R_BANK; waits: true } => {
  const fp = req.footprint;
  const water = req.support === 'water';
  const spot = padAt(ctx, slot, req, seat, reach);
  if (!spot.ok) return spot;
  const { lines, entry, cell, fpB, padTick } = spot.v;
  const { rotation, span } = seat;
  if (needGap && !hasFpGap(ctx, fpB)) return { ok: false, r: R_OVERLAP };
  const afloat = { support: 'water', rotation, footprintBounds: fpB, bounds: fpB } as const;
  if (water) {
    const cr = checkRect(ctx, fpB, TERRAIN.water, fpB);
    return cr >= 0 ? { ok: false, r: cr } : { ok: true, v: { ...afloat, padTick } };
  }
  // No walk within the lot is longer than its way off the street and along its front.
  const climb = Math.abs(padTick + (fp.doors[0]?.y ?? 0) - slot.anchor.y);
  if (climb > reach + span) return { ok: false, r: R_SLOPE };
  if (flooded(ctx, fpB, padTick)) return { ok: false, r: R_UNUSABLE };
  const front = frontOf(ctx, cell, lines, reach, slot.owner!);
  if (!bent && !straight(front, slot.dir)) return { ok: false, r: R_BANK, waits: true };
  const walks = walkLot(ctx, req, seat, front, fpB, padTick);
  if (walks && !walks.ok) {
    return { ok: false, r: R_DOOR };
  }
  const bounds = lotBounds(ctx, fpB, walks?.cells ?? []);
  const cr = checkRect(ctx, bounds, TERRAIN[req.support ?? 'land'], fpB);
  if (cr >= 0) return { ok: false, r: cr };
  return {
    ok: true,
    v: {
      rotation,
      entryNormal: rotateCardinal(slot.dir, 2),
      entryCell: entry,
      padTick,
      footprintBounds: fpB,
      bounds,
      walked: walks?.doors ?? [],
      front,
      ...(walks ? { added: walks.added } : {}),
      ...(req.support === 'shore' ? { support: 'shore' as const } : {}),
    },
  };
};

/** Every way off the street and plaza cells, nearest the root first. */
const slotsOf = (
  grid: UsableGrid,
  { publicCells: cells, publicMap }: Assembly,
  net: Network,
  classOf: (owner: string) => StreetClass | undefined,
): Slot[] => {
  const out: Slot[] = [];
  for (const anchor of cells) {
    if (anchor.surface !== 'street' && anchor.surface !== 'plaza') continue;
    const { x, z } = anchor;
    const plaza = net.plazas.find(({ bounds }) => within(bounds, x, z));
    const owner = plaza?.id ?? anchor.routeIds[0]!;
    // A square has no bands; a house on it stands as the main street sets its houses.
    const street = classOf(plaza ? net.mainId! : owner);
    const rule =
      plaza && street ? { ...street, curb: 0, shoulder: 0, sidewalk: 0, verge: 0 } : street;
    // A way off the street does not lead along it.
    for (const dir of CARDINALS) {
      const nx = x + dir.dx,
        nz = z + dir.dz;
      if (!inGrid(grid, nx, nz) || !publicMap.has(gridIndex(grid, nx, nz)))
        out.push({ anchor, owner, dir, street: rule });
    }
  }
  return out;
};

/** Ways onto water at most `far` cells straight off dry ground, nearest the root first. */
const waterSlots = (g: UsableGrid, root: Cell2, far: number): Slot[] => {
  const dry = (x: number, z: number) => !isMarked(g, g.water, x, z) && isMarked(g, g.usable, x, z);
  const out: Slot[] = [];
  g.water.forEach((wet, i) => {
    if (wet === 0) return;
    const x = g.minX + (i % g.sizeX);
    const z = g.minZ + Math.floor(i / g.sizeX);
    for (const dir of CARDINALS) {
      let k = 1;
      while (k <= far && !dry(x - dir.dx * k, z - dir.dz * k)) k += 1;
      if (k <= far) out.push({ anchor: { x: x - dir.dx, z: z - dir.dz, y: 0 }, dir });
    }
  });
  const away = ({ anchor: a, dir }: Slot): number =>
    Math.abs(a.x + dir.dx - root.x) + Math.abs(a.z + dir.dz - root.z);
  return out.sort((a, b) => away(a) - away(b));
};

/** Cardinal steps from the nearest of these frontage cells to a free bank; none without water. */
const bankDistance = (ctx: LotCtx, slots: readonly Slot[]): number | undefined => {
  let near = Infinity;
  for (const { anchor: a, dir } of waterSlots(ctx.g, { x: 0, z: 0 }, 1)) {
    const [x, z] = [a.x + dir.dx, a.z + dir.dz];
    if (ctx.occ[gridIndex(ctx.g, x, z)] !== OCC.free) continue;
    for (const { anchor: s } of slots) near = Math.min(near, Math.abs(s.x - x) + Math.abs(s.z - z));
  }
  return near < Infinity ? near : undefined;
};

/** The frontage a lot keeps open beside it, as the density curve asks at its distance. */
const keepOpen = (ctx: LotCtx, input: FrontageInput, slot: Slot, footprint: Bounds2): void => {
  const alongX = slot.dir.dz !== 0;
  const width = alongX ? footprint.maxX - footprint.minX + 1 : footprint.maxZ - footprint.minZ + 1;
  const cover = coverAt(input.zone.cover, slot.anchor.networkDistance ?? 0);
  const gap = Math.round(width * (1 / cover - 1));
  const [gx, gz] = alongX ? [gap, 0] : [0, gap];
  for (let z = footprint.minZ - gz; z <= footprint.maxZ + gz; z += 1) {
    for (let x = footprint.minX - gx; x <= footprint.maxX + gx; x += 1) {
      if (!inGrid(ctx.g, x, z)) continue;
      const i = gridIndex(ctx.g, x, z);
      if (ctx.occ[i] === OCC.free) ctx.occ[i] = OCC.shoulder;
    }
  }
};

const tryLot = (
  ctx: LotCtx,
  input: FrontageInput,
  slot: Slot,
  req: LotRequest,
  opt: { needGap: boolean; bent: boolean; trials: ShapeTrials },
): Res<Candidate> => {
  const {
    needGap,
    trials: { failed, seats },
  } = opt;
  const seen = failed.get(slot);
  if (seen !== undefined && (needGap || seen < WITH_GAP)) return { ok: false, r: seen % WITH_GAP };
  let worst: number | undefined;
  let waits = false;
  const seat = seats.get(slot.dir)!;
  for (const reach of reaches(ctx, input.seed, slot, req, seat)) {
    const base = buildBase(ctx, slot, req, opt, seat, reach);
    if (!base.ok) {
      waits ||= 'waits' in base;
      // A door without a walk says more than what another setback ran into; a missing bank less.
      if (base.r !== R_BANK && worst !== R_DOOR) worst = base.r;
      continue;
    }
    const { added, ...lot } = base.v;
    fillBox(lot.bounds, ctx.g, ctx.occ, OCC.lot);
    fillBox(lot.footprintBounds, ctx.g, ctx.occ, OCC.footprint);
    if (added) for (const [at, entry] of added) ctx.walks.held.set(at, entry);
    if (onLand(req)) keepOpen(ctx, input, slot, lot.footprintBounds);
    return { ok: true, v: lot };
  }
  const r = worst ?? R_BANK;
  if (!waits) failed.set(slot, r + (needGap ? WITH_GAP : 0));
  return { ok: false, r };
};

const recordLot = (v: Candidate, slot: Slot, seed: number, sourceId: string): SolvedLot => {
  const cell = 'entryCell' in v ? v.entryCell : { x: v.bounds.minX, z: v.bounds.minZ };
  const named = { id: stableId('lot', seed, sourceId, cell), sourceId };
  return v.support === 'water'
    ? { ...v, ...named }
    : { ...v, ...named, frontageId: slot.anchor.id!, frontPathId: slot.owner! };
};

/** Whether a slot is on what the author wrote: a square, or a stretch that was not grown. */
const writtenBy = ({ authored, plazas }: Network): ((slot: Slot) => boolean) => {
  const wrote = new Set<string>();
  for (const { pathId, width, pieces } of authored) {
    const { lo, hi } = crossOffsets(width);
    for (const piece of pieces)
      forEachStreetCell(piece, lo, hi, (x, z) => void wrote.add(`${pathId} ${x},${z}`));
  }
  const squares = new Set(plazas.map((plaza) => plaza.id));
  return ({ anchor, owner }) =>
    squares.has(owner!) || wrote.has(`${owner} ${anchor.x},${anchor.z}`);
};

/**
 * Whether a slot is on the side of its street asked for. The water side is the one whose ground
 * beyond the way is nearer water than the ground beyond the other; where neither is, both sides are
 * the land side. A slot off the end of a street looks along it and is on neither.
 */
const onBank =
  (grid: UsableGrid, shore: Int32Array, publicMap: LotCtx['publicMap'], side: 'water' | 'land') =>
  ({ anchor, dir, street }: Slot): boolean => {
    const at = (k: number) => {
      const x = Math.min(grid.minX + grid.sizeX - 1, Math.max(grid.minX, anchor.x + dir.dx * k));
      const z = Math.min(grid.minZ + grid.sizeZ - 1, Math.max(grid.minZ, anchor.z + dir.dz * k));
      return gridIndex(grid, x, z);
    };
    // Straight back over the whole way and its sides, the other side's ground begins.
    const other = at(-(street!.width + 2 * sideOf(street!)));
    if (publicMap.has(other)) return false;
    return (side === 'water') === shore[at(1)]! < shore[other]!;
  };

/**
 * The slots a request may take: afloat, those on the water; else those of the street or square it
 * names, on the bank it names, or all.
 */
const slotsAsked = (
  { g, publicMap }: LotCtx,
  { rootCell }: Assembly,
  slots: readonly Slot[],
  shore: Int32Array,
) => {
  let sea: Slot[] | undefined; // the water slots, one list for every water request
  return ({ support, front, side }: LotRequest): readonly Slot[] => {
    if (support === 'water') return (sea ??= waterSlots(g, rootCell, BANK_REACH));
    if (front === undefined) return slots;
    const named = slots.filter((s) => s.owner === front);
    if (!side) return named;
    return named.filter(onBank(g, shore, publicMap, side));
  };
};

/**
 * Outwards from the root: on land one house beside the last, gaps kept by the curve; a shore or
 * water lot with a free cell between houses. Rows stand beside straight frontage, and across a
 * bend only when that is not enough. `stood` are lots of the request that stand already.
 */
const placeRequest = (
  ctx: LotCtx,
  input: FrontageInput,
  req: LotRequest,
  slots: readonly Slot[],
  stood: readonly SolvedLot[],
): { ok: true; lots: SolvedLot[] } | { ok: false; error: FrontageError; lots: SolvedLot[] } => {
  const { seed } = input;
  const lots = stood.slice();
  const needGap = !onLand(req);
  const shape = shapeKey(req);
  let trials = ctx.trials.get(shape);
  if (!trials) {
    let seats = ctx.doorLog.seats.get(shape);
    if (!seats) {
      seats = new Map(CARDINALS.map((dir) => [dir, seatOf(req, dir)] as const));
      ctx.doorLog.seats.set(shape, seats);
    }
    trials = { seats, failed: new Map() };
    ctx.trials.set(shape, trials);
  }
  let rejected: number[] = [];
  for (const bent of [false, true]) {
    // The second round sees every slot, so it alone says why the rest found no place.
    rejected = [0, 0, 0, 0, 0, 0];
    for (const slot of slots) {
      if (lots.length === req.count) break;
      const res = tryLot(ctx, input, slot, req, { needGap, bent, trials });
      if (res.ok) lots.push(recordLot(res.v, slot, seed, req.sourceId));
      else if (res.r !== R_BANK) rejected[res.r]! += 1;
    }
  }
  if (lots.length > 0) ctx.doorLog.housed.add(shape);
  if (lots.length === req.count) return { ok: true, lots };
  const most = Math.max(...rejected);
  const why = most > 0 ? rejected.indexOf(most) : req.support === 'shore' ? R_BANK : R_UNUSABLE;
  const reason = REASONS[why]!;
  const failure = fail(reason.code, reason.constraint, {
    ...(why === R_BANK ? { bankDistance: bankDistance(ctx, slots) } : {}),
    lotId: `lot:${seed}:${req.sourceId}:${lots.length}`,
    requestId: req.sourceId,
    ...(req.front !== undefined ? { pathId: req.front } : {}),
    required: req.count,
    available: lots.length,
  });
  return { ...failure, lots };
};

const initOcc = (grid: UsableGrid, built: Assembly): Uint8Array => {
  const occ = new Uint8Array(grid.sizeX * grid.sizeZ);
  for (const s of built.sides) occ[gridIndex(grid, s.x, s.z)] = OCC.shoulder;
  for (const c of built.publicCells) occ[gridIndex(grid, c.x, c.z)] = OCC.public;
  return occ;
};

/** The ground that walks are found on: the streets and bands at their height. */
const walkSite = (
  input: FrontageInput,
  maxCutFill: number,
  built: Assembly,
  occ: Uint8Array,
  known: WalkMemo,
): WalkSite => {
  const { grid, seed, walkWidth = 0 } = input;
  const heights = Int32Array.from(grid.heightTicks);
  for (const c of [...built.sides, ...built.publicCells]) heights[gridIndex(grid, c.x, c.z)] = c.y;
  const taken = (i: number) => occ[i] !== OCC.free && occ[i] !== OCC.shoulder;
  return { grid, seed, walkWidth, maxCutFill, heights, taken, held: new Map(), known };
};

/** The largest footprint takes its place first, so the small fill what it leaves; then by ID. */
const inPlacingOrder = (
  requests: readonly LotRequest[],
  squares: ReadonlySet<string>,
): LotRequest[] => {
  const area = ({ footprint: fp }: LotRequest) => fp.sizeX * fp.sizeZ;
  const onSquare = ({ front }: LotRequest) => Number(front !== undefined && squares.has(front));
  return requests
    .slice()
    .sort(
      (a, b) =>
        onSquare(b) - onSquare(a) || area(b) - area(a) || compareText(a.sourceId, b.sourceId),
    );
};

/** What is wrong with the requests themselves, the first in placing order. */
const badRequest = (
  input: FrontageInput,
  requests: readonly LotRequest[],
  fronts: ReadonlySet<string>,
): FrontageError | null => {
  const seen = new Set<string>();
  for (const req of requests) {
    const ids = { requestId: req.sourceId };
    if (seen.has(req.sourceId)) return fail('invalid_input', 'duplicate_request', ids).error;
    seen.add(req.sourceId);
    const reqErr = validateReq(req, input.seed);
    if (reqErr) return reqErr;
    if (req.front !== undefined && !fronts.has(req.front)) {
      const lotId = `lot:${input.seed}:${req.sourceId}:0`;
      const named = { ...ids, lotId, pathId: req.front };
      return fail('no_frontage', 'missing_front_path', named).error;
    }
  }
  return null;
};

export type SolvedLots =
  | {
      readonly ok: true;
      readonly lots: SolvedLot[];
      readonly held: HeldWalks;
      /** The lots that took the front the author wrote, before any other. */
      readonly written: readonly SolvedLot[];
      /** How many lots of a request stand on extensions of the street it names. */
      readonly extended: readonly { readonly sourceId: string; readonly count: number }[];
    }
  | {
      readonly ok: false;
      readonly error: FrontageError;
      readonly lots?: SolvedLot[];
      readonly written?: readonly SolvedLot[];
    };

/**
 * Places every request; a request with `front` stays on that path or plaza, and takes what the
 * author wrote of it before any lot takes anything else. The lots are listed by request ID; a
 * failure carries those that stood before it.
 */
export const solveLots = (
  input: FrontageInput,
  maxCutFill: number,
  net: Network,
  built: Assembly,
  doorLog: DoorLog,
  /** Go on past a request that finds no place, to count what does stand. */
  every = false,
): SolvedLots => {
  const squares = new Set(net.plazas.map((p) => p.id));
  const requests = inPlacingOrder(input.placements ?? [], squares);
  if (requests.length === 0)
    return { ok: true, lots: [], held: new Map(), written: [], extended: [] };
  const fronts = new Set([...net.streets.map((s) => s.pathId), ...squares]);
  const bad = badRequest(input, requests, fronts);
  if (bad) return { ok: false, error: bad };
  const occ = initOcc(input.grid, built);
  const walks = walkSite(input, maxCutFill, built, occ, doorLog.walks);
  const { publicMap } = built;
  const trials = new Map<string, ShapeTrials>();
  const ctx: LotCtx = { g: input.grid, occ, maxCutFill, walks, publicMap, trials, doorLog };
  const classes = new Map(net.streets.map((s) => [s.pathId, s.street]));
  const slots = slotsOf(input.grid, built, net, (owner) => classes.get(owner));
  const slotsFor = slotsAsked(ctx, built, slots, net.shore);
  const onWritten = writtenBy(net);
  const first = new Map<string, readonly SolvedLot[]>();
  for (const req of requests) {
    if (req.front === undefined || req.support === 'water') continue;
    const own = slotsFor(req).filter(onWritten);
    first.set(req.sourceId, placeRequest(ctx, input, req, own, []).lots);
  }
  const written = [...first.values()].flat();
  const lots = written.slice();
  const extended: { sourceId: string; count: number }[] = [];
  let short: FrontageError | undefined;
  for (const req of requests) {
    const stood = first.get(req.sourceId);
    const res = placeRequest(ctx, input, req, slotsFor(req), stood ?? []);
    lots.push(...res.lots.slice(stood?.length ?? 0));
    const count = stood ? res.lots.length - stood.length : 0;
    if (count > 0) extended.push({ sourceId: req.sourceId, count });
    if (!res.ok) {
      short ??= res.error;
      if (!every) break;
    }
  }
  if (short) return { ok: false, error: short, lots, written };
  // A stable sort: the lots of one request stay in the order they were taken.
  lots.sort((a, b) => compareText(a.sourceId, b.sourceId));
  return { ok: true, lots, held: walks.held, written, extended };
};

/**
 * Lot placement: every branch gets a house, then building grows from the root. Frontage cells are
 * tried in order of network distance, so lots stand next to each other around the plaza and outer
 * ground stays free.
 * Density sizes yards on land only: area >= ceil(footprintArea / density). A shore or water lot
 * is its whole footprint, wet part included, and on a shore the walk to it.
 * Footprints receive a level pad at the lower median tick within maxCutFill;
 * approach climb satisfies |padTick - anchor.y| <= approachDepth + APPROACH_CLIMB_SLACK.
 * A shore or water lot keeps >= 1 free cell between its footprint and placed footprints; a land
 * lot does so with density < 1, when possible.
 * Shore: across a bank, door and approach dry, pad above the water.
 * Water: on level water at most BANK_REACH (4 cells, one gangway) straight off dry ground.
 * A `waterline` hull needs water as deep as its draft; afloat, the rest only overhangs.
 */
import {
  APPROACH_CLIMB_SLACK,
  CARDINALS,
  compareText,
  crossOffsets,
  fail,
  gridIndex,
  inGrid,
  isCardinal,
  isLandCell,
  lowerMedianBuf,
  rotateCardinal,
  rotationForTargetNormal,
  stableId,
  turnedPart,
} from './grid';
import type { Assembly } from './assemble';
import type { Network } from './network';
import type {
  Bounds2,
  Cardinal,
  Cell2,
  FrontageError,
  FrontageErrorCode,
  FrontageInput,
  LotBoundary,
  LotRequest,
  LotSupport,
  PublicCell,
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
const R_BANK = 4; // the spot does not stand across a bank; never outvotes another reason
const R_BARRED = 5; // fits, but this request may not use the door; counts as unusable
const WITH_GAP = 8; // added to a known failure that was seen with a gap asked
const REASONS: readonly { code: FrontageErrorCode; constraint: string }[] = [
  { code: 'unsatisfied_lot', constraint: 'no_non_overlapping_lot' },
  { code: 'slope', constraint: 'approach_slope_exceeded' },
  { code: 'slope', constraint: 'uneven_footprint' },
  { code: 'unsatisfied_lot', constraint: 'no_usable_frontage' },
  { code: 'no_frontage', constraint: 'no_shore_frontage' },
];

/** A way off a frontage cell of `owner` (path or plaza), or off a bank into water, ownerless. */
interface Slot {
  readonly anchor: WalkCell & { readonly id?: string };
  readonly owner?: string;
  readonly dir: Cardinal;
}
type Candidate =
  | Omit<StreetLot, 'id' | 'sourceId' | 'frontageId' | 'frontPathId'>
  | Omit<WaterLot, 'id' | 'sourceId'>;
interface LotCtx {
  readonly g: UsableGrid;
  readonly occ: Uint8Array;
  readonly maxCutFill: number;
  /** Per shape, slots whose base did not fit: ground only fills up, so they never fit later. */
  readonly failed: Map<string, Map<Slot, number>>;
}
type Res<T> = { ok: true; v: T } | { ok: false; r: number };

const onLand = ({ support = 'land' }: LotRequest): boolean => support === 'land';
const isMarked = (g: UsableGrid, mask: Uint8Array, x: number, z: number): boolean =>
  inGrid(g, x, z) && mask[gridIndex(g, x, z)]! !== 0;
const within = (b: Bounds2, x: number, z: number): boolean =>
  x >= b.minX && x <= b.maxX && z >= b.minZ && z <= b.maxZ;
const area = (b: Bounds2): number => (b.maxX - b.minX + 1) * (b.maxZ - b.minZ + 1);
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
  const ew = fp.entryWidth ?? 1;
  const hull = fp.waterline;
  const sizes = [fp.sizeX, fp.sizeZ, fp.approachDepth, ew, hull?.sizeX ?? 1, hull?.sizeZ ?? 1];
  const offsets = hull ? [hull.minX, hull.minZ, hull.draftTicks] : [];
  const ok =
    sizes.every((v) => Number.isInteger(v) && v > 0) &&
    offsets.every((v) => Number.isInteger(v) && v >= 0) &&
    (!hull || (hull.minX + hull.sizeX <= fp.sizeX && hull.minZ + hull.sizeZ <= fp.sizeZ)) &&
    [fp.entryNormal, hull?.bankSide ?? fp.entryNormal].every(isCardinal);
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
  const level = wet ? ctx.g.waterLevelTicks[i]! : ctx.g.heightTicks[i]!;
  if (held && level - ctx.g.heightTicks[i]! < footprint.waterline!.draftTicks)
    return { ok: false, r: R_UNUSABLE };
  return { ok: true, v: { wet, over, level } };
};

/** The tick of the level pad, once every cell under the footprint is free and fits the support. */
const padUnder = (
  ctx: LotCtx,
  req: LotRequest,
  cell: (d: number, t: number) => [number, number],
  depth: number,
  lines: readonly number[],
  streetY: number,
  hull?: Bounds2,
): Res<number> => {
  const { support, footprint } = req;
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
  const padTick = water
    ? top
    : support === 'shore'
      ? Math.max(ctx.g.heightTicks[gridIndex(ctx.g, ...cell(0, 0))]!, top + 1)
      : lowerMedianBuf(ticks, ticks.length);
  const rough = ticks.some((ty) => Math.abs(ty - padTick) > ctx.maxCutFill);
  const tilted = water && (overhung > top || surfaces.some((ty) => ty !== top));
  if (rough || tilted) return { ok: false, r: R_UNEVEN };
  if (!water && Math.abs(padTick - streetY) > footprint.approachDepth + APPROACH_CLIMB_SLACK) {
    return { ok: false, r: R_SLOPE };
  }
  return { ok: true, v: padTick };
};

/** How a footprint sits at a slot: its turn, its depth away and its lines across. */
const seatOf = ({ footprint: fp, support }: LotRequest, dir: Cardinal) => {
  // A lot afloat that names the side for the bank has no door to line up.
  const side = support === 'water' ? fp.waterline?.bankSide : undefined;
  const rotation = rotationForTargetNormal(side ?? fp.entryNormal, rotateCardinal(dir, 2));
  const deepX = (dir.dx !== 0) !== ((rotation & 1) === 1);
  const depth = deepX ? fp.sizeX : fp.sizeZ;
  const span = deepX ? fp.sizeZ : fp.sizeX;
  const loSpan = -Math.floor((span - 1) / 2) - (side ? 0 : (fp.entryOffset ?? 0));
  const door = crossOffsets(fp.entryWidth ?? 1);
  const framed = side !== undefined || (loSpan <= door.lo && loSpan + span - 1 >= door.hi);
  return { rotation, depth, span, loSpan, door, framed };
};

const buildBase = (ctx: LotCtx, slot: Slot, req: LotRequest, needGap: boolean): Res<Candidate> => {
  const fp = req.footprint;
  const water = req.support === 'water';
  const shore = req.support === 'shore';
  const reach = water ? 0 : fp.approachDepth;
  const entryNormal = rotateCardinal(slot.dir, 2);
  const { rotation, depth, span, loSpan, door, framed } = seatOf(req, slot.dir);
  const [ex, ez] = stepAt(slot.anchor, slot.dir, reach + 1, 0);
  const entry = { x: ex, z: ez, y: 0 };
  const cell = (d: number, t: number) => stepAt(entry, slot.dir, d, t);
  const wet = (d: number, t: number) => isMarked(ctx.g, ctx.g.water, ...cell(d, t));
  const lines = Array.from({ length: span }, (_, k) => loSpan + k);
  if (shore && !acrossBank(wet, depth, lines, door)) return { ok: false, r: R_BANK };
  const app: WalkCell[] = [];
  for (let k = 1; k <= reach; k += 1) {
    for (let t = door.lo; t <= door.hi; t += 1) {
      const [x, z] = stepAt(slot.anchor, slot.dir, k, t);
      const r = checkCell(ctx, x, z, true, 'dry');
      if (r >= 0) return { ok: false, r };
      app.push({ x, z, y: ctx.g.heightTicks[gridIndex(ctx.g, x, z)]! });
    }
  }
  if (!framed) return { ok: false, r: R_UNUSABLE };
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
  const pad = padUnder(ctx, req, cell, depth, lines, slot.anchor.y, hull);
  if (!pad.ok) return pad;
  if (needGap && !hasFpGap(ctx, fpB)) return { ok: false, r: R_OVERLAP };
  const bounds = { ...fpB };
  for (const ac of app) {
    bounds.minX = Math.min(bounds.minX, ac.x);
    bounds.maxX = Math.max(bounds.maxX, ac.x);
    bounds.minZ = Math.min(bounds.minZ, ac.z);
    bounds.maxZ = Math.max(bounds.maxZ, ac.z);
  }
  const cr = checkRect(ctx, bounds, TERRAIN[req.support ?? 'land'], fpB);
  if (cr >= 0) return { ok: false, r: cr };
  if (req.barred?.some((c) => c.x === ex && c.z === ez)) return { ok: false, r: R_BARRED };
  const afloat = { support: 'water', rotation, footprintBounds: fpB, bounds } as const;
  if (water) return { ok: true, v: { ...afloat, padTick: pad.v } };
  return {
    ok: true,
    v: {
      rotation,
      entryNormal,
      entryCell: { x: ex, z: ez, y: pad.v },
      padTick: pad.v,
      approachCells: app,
      footprintBounds: fpB,
      bounds,
      ...(shore ? { support: 'shore' as const } : {}),
    },
  };
};

/** The row of `b` on the side that faces `v`. */
const edgeRow = (b: Bounds2, v: Cardinal): Bounds2 => ({
  minX: v.dx > 0 ? b.maxX : b.minX,
  maxX: v.dx < 0 ? b.minX : b.maxX,
  minZ: v.dz > 0 ? b.maxZ : b.minZ,
  maxZ: v.dz < 0 ? b.minZ : b.maxZ,
});

/** Grows a land lot left, right and back in turn until it has its area or every side is blocked. */
const expandYard = (ctx: LotCtx, base: Bounds2, dir: Cardinal, minArea: number): Res<Bounds2> => {
  const sides = [rotateCardinal(dir, 1), rotateCardinal(dir, 3), dir];
  let cur = base;
  let blocked = 0;
  for (let step = 0; area(cur) < minArea; step += 1) {
    const v = sides[step % sides.length]!;
    const next: Bounds2 = {
      minX: cur.minX + Math.min(v.dx, 0),
      maxX: cur.maxX + Math.max(v.dx, 0),
      minZ: cur.minZ + Math.min(v.dz, 0),
      maxZ: cur.maxZ + Math.max(v.dz, 0),
    };
    const r = checkRect(ctx, edgeRow(next, v), 'dry');
    if (r < 0) cur = next;
    blocked = r < 0 ? 0 : blocked + 1;
    if (blocked === sides.length) return { ok: false, r };
  }
  return { ok: true, v: cur };
};

/**
 * How far the deepest requested lot reaches from its street to the back of its yard on free
 * ground, where `expandYard` grows freely; 0 without requests.
 */
export const deepestLot = ({ placements = [], zone, grid }: FrontageInput): number => {
  let deepest = 0;
  for (const { footprint: fp, support } of placements) {
    if (support === 'water') continue;
    const deep = fp.entryNormal.dz !== 0 ? fp.sizeZ : fp.sizeX;
    let span = fp.sizeX + fp.sizeZ - deep;
    let depth = fp.approachDepth + deep;
    const minArea = support === 'shore' ? 0 : Math.ceil((fp.sizeX * fp.sizeZ) / zone.density);
    for (let step = 0; span * depth < minArea && depth < grid.sizeX; step += 1) {
      if (step % 3 === 2) depth += 1;
      else span += 1;
    }
    deepest = Math.max(deepest, depth);
  }
  return deepest;
};

/** Every way off the street and plaza cells, nearest the root first. */
const slotsOf = (cells: readonly PublicCell[], net: Network): Slot[] => {
  const out: Slot[] = [];
  for (const anchor of cells) {
    if (anchor.surface !== 'street' && anchor.surface !== 'plaza') continue;
    const { x, z } = anchor;
    const plaza = net.plazas.find(({ bounds }) => within(bounds, x, z));
    const owner = plaza?.id ?? anchor.routeIds[0]!;
    for (const dir of CARDINALS) out.push({ anchor, owner, dir });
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

const tryLot = (
  ctx: LotCtx,
  slot: Slot,
  req: LotRequest,
  opt: { minArea: number; needGap: boolean; counted: boolean; failed: Map<Slot, number> },
): Res<Candidate> => {
  const { needGap, failed } = opt;
  const seen = failed.get(slot);
  if (seen !== undefined && (needGap || seen < WITH_GAP)) {
    const r = seen % WITH_GAP;
    if (!opt.counted || r === R_OVERLAP || r === R_BANK) return { ok: false, r };
  }
  const base = buildBase(ctx, slot, req, needGap);
  if (!base.ok) {
    if (base.r === R_BARRED) return { ok: false, r: R_UNUSABLE };
    failed.set(slot, base.r + (needGap ? WITH_GAP : 0));
    return base;
  }
  const own = { ok: true, v: base.v.bounds } as const;
  const grown = onLand(req) ? expandYard(ctx, base.v.bounds, slot.dir, opt.minArea) : own;
  if (!grown.ok) return grown;
  fillBox(grown.v, ctx.g, ctx.occ, OCC.lot);
  fillBox(base.v.footprintBounds, ctx.g, ctx.occ, OCC.footprint);
  return { ok: true, v: { ...base.v, bounds: grown.v } };
};

const recordLot = (v: Candidate, slot: Slot, seed: number, sourceId: string): LotBoundary => {
  const cell = 'entryCell' in v ? v.entryCell : { x: v.bounds.minX, z: v.bounds.minZ };
  const named = { id: stableId('lot', seed, sourceId, cell), sourceId };
  return v.support === 'water'
    ? { ...v, ...named }
    : { ...v, ...named, frontageId: slot.anchor.id!, frontPathId: slot.owner! };
};

/**
 * First a house for each branch in `bare`, then outwards from the root for the rest; on land each
 * with a free cell between houses, then without if houses remain.
 */
const placeRequest = (
  ctx: LotCtx,
  input: FrontageInput,
  req: LotRequest,
  slots: readonly Slot[],
  bare: Set<string>,
): { ok: true; lots: LotBoundary[] } | { ok: false; error: FrontageError } => {
  const { seed, zone } = input;
  const minArea = Math.ceil((req.footprint.sizeX * req.footprint.sizeZ) / zone.density);
  const lots: LotBoundary[] = [];
  const rejected = [0, 0, 0, 0];
  const gaps = !onLand(req) ? [true] : zone.density < 1 ? [true, false] : [false];
  const passes = [true, false].flatMap((lane) => gaps.map((needGap) => ({ lane, needGap })));
  const shape = JSON.stringify([req.footprint, req.support]);
  const failed = ctx.failed.get(shape) ?? new Map<Slot, number>();
  ctx.failed.set(shape, failed);
  for (const [pass, { lane, needGap }] of passes.entries()) {
    for (const slot of slots) {
      if (lots.length === req.count) return { ok: true, lots };
      if (lane && !bare.has(slot.owner!)) continue;
      const counted = pass === passes.length - 1; // the last pass says why lots are missing
      const res = tryLot(ctx, slot, req, { minArea, needGap, counted, failed });
      if (res.ok) {
        lots.push(recordLot(res.v, slot, seed, req.sourceId));
        bare.delete(slot.owner!);
      } else if (counted && res.r !== R_BANK) rejected[res.r]! += 1;
    }
  }
  if (lots.length === req.count) return { ok: true, lots };
  const most = Math.max(...rejected);
  const why = most > 0 ? rejected.indexOf(most) : req.support === 'shore' ? R_BANK : R_UNUSABLE;
  const reason = REASONS[why]!;
  return fail(reason.code, reason.constraint, {
    ...(why === R_BANK ? { bankDistance: bankDistance(ctx, slots) } : {}),
    lotId: `lot:${seed}:${req.sourceId}:${lots.length}`,
    requestId: req.sourceId,
    ...(req.front !== undefined ? { pathId: req.front } : {}),
    required: req.count,
    available: lots.length,
  });
};

const initOcc = (grid: UsableGrid, built: Assembly): Uint8Array => {
  const occ = new Uint8Array(grid.sizeX * grid.sizeZ);
  for (const s of built.shoulders) occ[gridIndex(grid, s.x, s.z)] = OCC.shoulder;
  for (const c of built.publicCells) occ[gridIndex(grid, c.x, c.z)] = OCC.public;
  return occ;
};

/** Places every request in ID order; a request with `front` stays on that path or plaza. */
export const solveLots = (
  input: FrontageInput,
  maxCutFill: number,
  net: Network,
  built: Assembly,
): { ok: true; lots: LotBoundary[] } | { ok: false; error: FrontageError } => {
  const requests = (input.placements ?? []).slice();
  if (requests.length === 0) return { ok: true, lots: [] };
  const occ = initOcc(input.grid, built);
  const ctx: LotCtx = { g: input.grid, occ, maxCutFill, failed: new Map() };
  const slots = slotsOf(built.publicCells, net);
  const fronts = new Set([...net.streets.map((s) => s.pathId), ...net.plazas.map((p) => p.id)]);
  const lots: LotBoundary[] = [];
  const bare = new Set(net.branchIds);
  let sea: Slot[] | undefined; // the water slots, one list for every water request
  const seen = new Set<string>();
  for (const req of requests.sort((a, b) => compareText(a.sourceId, b.sourceId))) {
    if (seen.has(req.sourceId)) {
      return fail('invalid_input', 'duplicate_request', { requestId: req.sourceId });
    }
    seen.add(req.sourceId);
    const reqErr = validateReq(req, input.seed);
    if (reqErr) return { ok: false, error: reqErr };
    if (req.front !== undefined && !fronts.has(req.front)) {
      return fail('no_frontage', 'missing_front_path', {
        lotId: `lot:${input.seed}:${req.sourceId}:0`,
        requestId: req.sourceId,
        pathId: req.front,
      });
    }
    const wet = req.support === 'water' && (sea ??= waterSlots(ctx.g, built.rootCell, BANK_REACH));
    const own = wet || slots.filter((s) => req.front === undefined || s.owner === req.front);
    const res = placeRequest(ctx, input, req, own, bare);
    if (!res.ok) return res;
    lots.push(...res.lots);
  }
  return { ok: true, lots };
};

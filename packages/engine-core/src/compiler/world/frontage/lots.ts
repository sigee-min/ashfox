/**
 * Lot placement along the streets. Frontage cells are tried in order of network distance, so
 * houses stand next to each other round the squares and outer ground stays free. A land lot is its
 * footprint and the walk to it, set back from the bands of its street by a distance of the class;
 * the density curve says how much of the frontage beside it stays open. There are no yards. A
 * shore or water lot is its whole footprint, wet part included, and on a shore the walk to it.
 * Footprints receive a level pad at the lower median tick within maxCutFill; the walk climbs at
 * most one tick in each of its steps.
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
  readonly anchor: WalkCell & { readonly id?: string; readonly networkDistance?: number };
  readonly owner?: string;
  readonly dir: Cardinal;
  /** The class whose bands and setback lie between the anchor and a house. */
  readonly street?: StreetClass;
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
/** The cells a footprint is moved back from its street, the first to try first. */
const setbacks = (seed: number, { anchor, street }: Slot): number[] => {
  if (!street) return [0];
  const [least, most] = street.setback;
  const count = most - least + 1;
  const mixed = Math.imul(anchor.x, 73856093) ^ Math.imul(anchor.z, 19349663) ^ seed;
  const first = (mixed >>> 0) % count;
  return Array.from({ length: count }, (_, i) => least + ((first + i) % count));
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
  reach: number,
  hull?: Bounds2,
): Res<number> => {
  const { support } = req;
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
  // Each cell of the walk and the step onto the pad climb one tick.
  if (!water && Math.abs(padTick - streetY) > reach + 1) {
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

const buildBase = (
  ctx: LotCtx,
  slot: Slot,
  req: LotRequest,
  needGap: boolean,
  setback: number,
): Res<Candidate> => {
  const fp = req.footprint;
  const water = req.support === 'water';
  const shore = req.support === 'shore';
  const bands = slot.street ? sideOf(slot.street) : 0;
  const reach = water ? 0 : bands + setback + fp.approachDepth;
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
  const pad = padUnder(ctx, req, cell, depth, lines, slot.anchor.y, reach, hull);
  if (!pad.ok) return pad;
  if (needGap && !hasFpGap(ctx, fpB)) return { ok: false, r: R_OVERLAP };
  const bounds = { ...fpB };
  // The walk crosses the bands of the street, which stay the street's.
  for (const ac of app.filter((cell) => !isBand(ctx, cell.x, cell.z))) {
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

/** Every way off the street and plaza cells, nearest the root first. */
const slotsOf = (
  cells: readonly PublicCell[],
  net: Network,
  classOf: (owner: string) => StreetClass | undefined,
): Slot[] => {
  const out: Slot[] = [];
  const taken = new Set(cells.map((cell) => `${cell.x},${cell.z}`));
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
    for (const dir of CARDINALS)
      if (!taken.has(`${x + dir.dx},${z + dir.dz}`)) out.push({ anchor, owner, dir, street: rule });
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
  opt: { needGap: boolean; counted: boolean; failed: Map<Slot, number> },
): Res<Candidate> => {
  const { needGap, failed } = opt;
  const seen = failed.get(slot);
  if (seen !== undefined && (needGap || seen < WITH_GAP)) {
    const r = seen % WITH_GAP;
    if (!opt.counted || r === R_OVERLAP || r === R_BANK) return { ok: false, r };
  }
  let worst = R_UNUSABLE;
  let barred = false;
  for (const setback of setbacks(input.seed, slot)) {
    const base = buildBase(ctx, slot, req, needGap, setback);
    if (!base.ok) {
      barred ||= base.r === R_BARRED;
      if (base.r !== R_BARRED) worst = base.r;
      continue;
    }
    fillBox(base.v.bounds, ctx.g, ctx.occ, OCC.lot);
    fillBox(base.v.footprintBounds, ctx.g, ctx.occ, OCC.footprint);
    if (onLand(req)) keepOpen(ctx, input, slot, base.v.footprintBounds);
    return base;
  }
  if (!barred) failed.set(slot, worst + (needGap ? WITH_GAP : 0));
  return { ok: false, r: worst };
};

const recordLot = (v: Candidate, slot: Slot, seed: number, sourceId: string): LotBoundary => {
  const cell = 'entryCell' in v ? v.entryCell : { x: v.bounds.minX, z: v.bounds.minZ };
  const named = { id: stableId('lot', seed, sourceId, cell), sourceId };
  return v.support === 'water'
    ? { ...v, ...named }
    : { ...v, ...named, frontageId: slot.anchor.id!, frontPathId: slot.owner! };
};

/**
 * Outwards from the root: on land one house beside the last, gaps kept by the curve; a shore or
 * water lot with a free cell between houses.
 */
const placeRequest = (
  ctx: LotCtx,
  input: FrontageInput,
  req: LotRequest,
  slots: readonly Slot[],
): { ok: true; lots: LotBoundary[] } | { ok: false; error: FrontageError } => {
  const { seed } = input;
  const lots: LotBoundary[] = [];
  const rejected = [0, 0, 0, 0];
  const needGap = !onLand(req);
  const shape = JSON.stringify([req.footprint, req.support]);
  const failed = ctx.failed.get(shape) ?? new Map<Slot, number>();
  ctx.failed.set(shape, failed);
  for (const slot of slots) {
    if (lots.length === req.count) break;
    const res = tryLot(ctx, input, slot, req, { needGap, counted: true, failed });
    if (res.ok) lots.push(recordLot(res.v, slot, seed, req.sourceId));
    else if (res.r !== R_BANK) rejected[res.r]! += 1;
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
  for (const s of built.sides) occ[gridIndex(grid, s.x, s.z)] = OCC.shoulder;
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
  const classes = new Map(net.streets.map((s) => [s.pathId, s.street]));
  const slots = slotsOf(built.publicCells, net, (owner) => classes.get(owner));
  const fronts = new Set([...net.streets.map((s) => s.pathId), ...net.plazas.map((p) => p.id)]);
  const lots: LotBoundary[] = [];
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
    const res = placeRequest(ctx, input, req, own);
    if (!res.ok) return res;
    lots.push(...res.lots);
  }
  return { ok: true, lots };
};

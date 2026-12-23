/**
 * Lot placement: every branch gets a house, then building grows from the root. Frontage cells are
 * tried in order of network distance, so lots stand next to each other around the plaza and outer
 * ground stays free.
 * Density is footprint coverage per lot: area >= ceil(footprintArea / density).
 * Footprints receive a level pad at the lower median tick within maxCutFill;
 * approach climb satisfies |padTick - anchor.y| <= approachDepth + APPROACH_CLIMB_SLACK.
 * With density < 1, footprints keep >= 1 free cell from neighboring footprints when possible.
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
} from './grid';
import type { Assembly } from './assemble';
import type { Network } from './network';
import type {
  Bounds2,
  Cardinal,
  FrontageError,
  FrontageErrorCode,
  FrontageInput,
  LotBoundary,
  LotRequest,
  PublicCell,
  QuarterTurn,
  UsableGrid,
  WalkCell,
} from './types';

const OCC = { free: 0, unusable: 1, public: 2, shoulder: 3, lot: 4, footprint: 5 } as const;
const R_OVERLAP = 0;
const R_SLOPE = 1;
const R_UNEVEN = 2;
const R_UNUSABLE = 3;
const REASONS: readonly { code: FrontageErrorCode; constraint: string }[] = [
  { code: 'unsatisfied_lot', constraint: 'no_non_overlapping_lot' },
  { code: 'slope', constraint: 'approach_slope_exceeded' },
  { code: 'slope', constraint: 'uneven_footprint' },
  { code: 'unsatisfied_lot', constraint: 'no_usable_frontage' },
];

/** One way off a frontage cell; `owner` is the path or plaza the cell belongs to. */
interface Slot {
  readonly anchor: PublicCell;
  readonly owner: string;
  readonly dir: Cardinal;
}
interface Candidate {
  readonly rotation: QuarterTurn;
  readonly entryNormal: Cardinal;
  readonly entryCell: WalkCell;
  readonly padTick: number;
  readonly approachCells: readonly WalkCell[];
  readonly footprintBounds: Bounds2;
  readonly bounds: Bounds2;
}
interface LotCtx {
  readonly g: UsableGrid;
  readonly occ: Uint8Array;
  readonly maxCutFill: number;
}
type Res<T> = { ok: true; v: T } | { ok: false; r: number };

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

const checkOcc = (ctx: LotCtx, x: number, z: number, allowSh: boolean): number => {
  if (!inGrid(ctx.g, x, z)) return R_UNUSABLE;
  const v = ctx.occ[gridIndex(ctx.g, x, z)]!;
  return v === OCC.free || (v === OCC.shoulder && allowSh)
    ? -1
    : v === OCC.unusable
      ? R_UNUSABLE
      : R_OVERLAP;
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
  const ok =
    [fp.sizeX, fp.sizeZ, fp.approachDepth, ew].every((v) => Number.isInteger(v) && v > 0) &&
    isCardinal(fp.entryNormal);
  return ok ? null : fail('invalid_input', 'invalid_footprint', ids).error;
};

const checkRect = (ctx: LotCtx, b: Bounds2, skip?: Bounds2): number => {
  for (let z = b.minZ; z <= b.maxZ; z += 1) {
    for (let x = b.minX; x <= b.maxX; x += 1) {
      if (skip && x >= skip.minX && x <= skip.maxX && z >= skip.minZ && z <= skip.maxZ) continue;
      const r = checkOcc(ctx, x, z, true);
      if (r >= 0) return r;
    }
  }
  return -1;
};

const buildBase = (ctx: LotCtx, slot: Slot, req: LotRequest, needGap: boolean): Res<Candidate> => {
  const fp = req.footprint;
  const { lo: eLo, hi: eHi } = crossOffsets(fp.entryWidth ?? 1);
  const app: WalkCell[] = [];
  for (let k = 1; k <= fp.approachDepth; k += 1) {
    for (let t = eLo; t <= eHi; t += 1) {
      const [x, z] = stepAt(slot.anchor, slot.dir, k, t);
      const r = checkOcc(ctx, x, z, true);
      if (r >= 0) return { ok: false, r };
      app.push({ x, z, y: ctx.g.heightTicks[gridIndex(ctx.g, x, z)]! });
    }
  }
  const [ex, ez] = stepAt(slot.anchor, slot.dir, fp.approachDepth + 1, 0);
  const entryNormal = rotateCardinal(slot.dir, 2);
  const rotation = rotationForTargetNormal(fp.entryNormal, entryNormal);
  const deepX = (slot.dir.dx !== 0) !== ((rotation & 1) === 1);
  const depth = deepX ? fp.sizeX : fp.sizeZ;
  const span = deepX ? fp.sizeZ : fp.sizeX;
  const loSpan = -Math.floor((span - 1) / 2) - (fp.entryOffset ?? 0);
  if (loSpan > eLo || loSpan + span - 1 < eHi) return { ok: false, r: R_UNUSABLE };
  const entry = { x: ex, z: ez, y: 0 };
  const ticks: number[] = [];
  for (let d = 0; d < depth; d += 1) {
    for (let t = loSpan; t < loSpan + span; t += 1) {
      const [x, z] = stepAt(entry, slot.dir, d, t);
      const r = checkOcc(ctx, x, z, false);
      if (r >= 0) return { ok: false, r };
      ticks.push(ctx.g.heightTicks[gridIndex(ctx.g, x, z)]!);
    }
  }
  const padTick = lowerMedianBuf(ticks, ticks.length);
  if (ticks.some((ty) => Math.abs(ty - padTick) > ctx.maxCutFill))
    return { ok: false, r: R_UNEVEN };
  if (Math.abs(padTick - slot.anchor.y) > fp.approachDepth + APPROACH_CLIMB_SLACK) {
    return { ok: false, r: R_SLOPE };
  }
  const near = stepAt(entry, slot.dir, 0, loSpan);
  const far = stepAt(entry, slot.dir, depth - 1, loSpan + span - 1);
  const fpB: Bounds2 = {
    minX: Math.min(near[0], far[0]),
    minZ: Math.min(near[1], far[1]),
    maxX: Math.max(near[0], far[0]),
    maxZ: Math.max(near[1], far[1]),
  };
  if (needGap && !hasFpGap(ctx, fpB)) return { ok: false, r: R_OVERLAP };
  const bounds = { ...fpB };
  for (const ac of app) {
    bounds.minX = Math.min(bounds.minX, ac.x);
    bounds.maxX = Math.max(bounds.maxX, ac.x);
    bounds.minZ = Math.min(bounds.minZ, ac.z);
    bounds.maxZ = Math.max(bounds.maxZ, ac.z);
  }
  const cr = checkRect(ctx, bounds, fpB);
  if (cr >= 0) return { ok: false, r: cr };
  return {
    ok: true,
    v: {
      rotation,
      entryNormal,
      entryCell: { x: ex, z: ez, y: padTick },
      padTick,
      approachCells: app,
      footprintBounds: fpB,
      bounds,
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

/** Grows the yard left, right and back in turn until it has its area or every side is blocked. */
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
    const strip = edgeRow(next, v);
    const r = checkRect(ctx, strip);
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
  for (const { footprint: fp } of placements) {
    const deep = fp.entryNormal.dz !== 0 ? fp.sizeZ : fp.sizeX;
    let span = fp.sizeX + fp.sizeZ - deep;
    let depth = fp.approachDepth + deep;
    const minArea = Math.ceil((fp.sizeX * fp.sizeZ) / zone.density);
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
    const plaza = net.plazas.find(
      ({ bounds: b }) => x >= b.minX && x <= b.maxX && z >= b.minZ && z <= b.maxZ,
    );
    const owner = plaza?.id ?? anchor.routeIds[0]!;
    for (const dir of CARDINALS) out.push({ anchor, owner, dir });
  }
  return out;
};

const tryLot = (
  ctx: LotCtx,
  slot: Slot,
  req: LotRequest,
  opt: { minArea: number; needGap: boolean },
): Res<Candidate> => {
  const base = buildBase(ctx, slot, req, opt.needGap);
  if (!base.ok) return base;
  const { x, z } = base.v.entryCell;
  if (req.barred?.some((c) => c.x === x && c.z === z)) return { ok: false, r: R_UNUSABLE };
  const grown = expandYard(ctx, base.v.bounds, slot.dir, opt.minArea);
  if (!grown.ok) return grown;
  fillBox(grown.v, ctx.g, ctx.occ, OCC.lot);
  fillBox(base.v.footprintBounds, ctx.g, ctx.occ, OCC.footprint);
  return { ok: true, v: { ...base.v, bounds: grown.v } };
};

/**
 * First a house for each branch in `bare`, then outwards from the root for the rest; each with a
 * free cell between houses, then without if houses remain.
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
  const gaps = zone.density < 1 ? [true, false] : [false];
  const passes = [true, false].flatMap((lane) => gaps.map((needGap) => ({ lane, needGap })));
  for (const { lane, needGap } of passes) {
    for (const slot of slots) {
      if (lots.length === req.count) return { ok: true, lots };
      if (lane && !bare.has(slot.owner)) continue;
      const res = tryLot(ctx, slot, req, { minArea, needGap });
      if (res.ok) {
        lots.push({
          ...res.v,
          id: stableId('lot', seed, req.sourceId, res.v.entryCell),
          sourceId: req.sourceId,
          frontageId: slot.anchor.id,
          frontPathId: slot.owner,
        });
        bare.delete(slot.owner);
      } else if (!lane && !needGap) rejected[res.r]! += 1;
    }
  }
  if (lots.length === req.count) return { ok: true, lots };
  const most = Math.max(...rejected);
  const reason = REASONS[most > 0 ? rejected.indexOf(most) : R_UNUSABLE]!;
  return fail(reason.code, reason.constraint, {
    lotId: `lot:${seed}:${req.sourceId}:${lots.length}`,
    requestId: req.sourceId,
    ...(req.front !== undefined ? { pathId: req.front } : {}),
    required: req.count,
    available: lots.length,
  });
};

const initOcc = (grid: UsableGrid, built: Assembly): Uint8Array => {
  const n = grid.sizeX * grid.sizeZ;
  const occ = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) occ[i] = isLandCell(grid, i) ? OCC.free : OCC.unusable;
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
  const ctx: LotCtx = { g: input.grid, occ: initOcc(input.grid, built), maxCutFill };
  const slots = slotsOf(built.publicCells, net);
  const fronts = new Set([...net.streets.map((s) => s.pathId), ...net.plazas.map((p) => p.id)]);
  const lots: LotBoundary[] = [];
  const bare = new Set(net.branchIds);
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
    const own = slots.filter((s) => req.front === undefined || s.owner === req.front);
    const res = placeRequest(ctx, input, req, own, bare);
    if (!res.ok) return res;
    lots.push(...res.lots);
  }
  return { ok: true, lots };
};

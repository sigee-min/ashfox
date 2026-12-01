import type { CardinalFacing, IntVec3 } from '../../../project/structure/contract';
import { parseBlockState } from '../../../project/structure/state';
import { withStairFacing } from '../ops/octagon';
import type { RoofOpInput, RoofVoxelAccess, StateResolver, VoxelSetter } from './roofTypes';
import { resolveSolidRoofBacking } from './roofValley';

export interface AbuttingGableEnds {
  readonly abutMin: boolean;
  readonly abutMax: boolean;
}

const isStairOrSlab = (state: string): boolean => {
  const name = parseBlockState(state).name;
  return name.endsWith('_stairs') || name.endsWith('_slab');
};

/** Detects whether either gable end abuts an existing higher or same-base roof. */
export const detectAbuttingGableEnds = (
  op: RoofOpInput,
  min: IntVec3,
  max: IntVec3,
): AbuttingGableEnds => {
  const access = op.access;
  if (!access || op.style !== 'gable') return { abutMin: false, abutMax: false };
  const alongX = op.axis === 'x';
  const [minU, maxU] = alongX ? [min[0], max[0]] : [min[2], max[2]];
  const [minV, maxV] = alongX ? [min[2], max[2]] : [min[0], max[0]];
  const midV = Math.floor((minV + maxV) / 2);
  const even = (maxV - minV) % 2 === 1;
  const hits = (u: number, v: number) =>
    access.prevRoofMaxY(alongX ? u : v, alongX ? v : u) >= min[1];
  const check = (u: number, dir: number) =>
    hits(u, midV) ||
    hits(u + dir, midV) ||
    (even && (hits(u, midV + 1) || hits(u + dir, midV + 1)));
  return { abutMin: check(minU, -1), abutMax: check(maxU, 1) };
};

const backAbuttingColumn = (
  access: RoofVoxelAccess,
  x: number,
  y: number,
  z: number,
  minY: number,
  backing: string,
): void => {
  for (let curY = y - 1; curY >= minY; curY -= 1) {
    if (!access.inBounds(x, curY, z) || access.isInsideRoom(x, curY, z)) break;
    const existing = access.readVoxel(x, curY, z);
    if (existing !== null && !isStairOrSlab(existing)) break;
    access.forcePut(x, curY, z, backing, null);
  }
};

interface AbutExtendCtx {
  readonly access: RoofVoxelAccess;
  readonly op: RoofOpInput;
  readonly uStart: number;
  readonly dir: number;
  readonly minY: number;
  readonly alongX: boolean;
  readonly backing: string;
  readonly stairState: string;
  readonly ridge: { readonly state: string; readonly assetAlias: string | null };
  readonly fA: CardinalFacing;
  readonly fB: CardinalFacing;
  readonly valleyPut: VoxelSetter;
  readonly cells: IntVec3[];
}

const extendRidgeInward = (ctx: AbutExtendCtx, vPos: number, y: number): void => {
  for (let step = 1; step <= 12; step += 1) {
    const w = ctx.uStart + ctx.dir * step;
    const [wx, wz] = ctx.alongX ? [w, vPos] : [vPos, w];
    const prevMax = ctx.access.prevRoofMaxY(wx, wz);
    if (prevMax < ctx.minY || !ctx.access.inBounds(wx, y, wz)) break;
    const cur = ctx.access.readVoxel(wx, y, wz);
    if (cur !== null && prevMax >= y) break;
    ctx.valleyPut(wx, y, wz, ctx.ridge.state, ctx.ridge.assetAlias);
    ctx.cells.push([wx, y, wz]);
    backAbuttingColumn(ctx.access, wx, y, wz, ctx.minY, ctx.backing);
  }
};

const extendSlopeSideInward = (
  ctx: AbutExtendCtx,
  vPos: number,
  y: number,
  state: string,
): void => {
  for (let step = 1; step <= 12; step += 1) {
    const w = ctx.uStart + ctx.dir * step;
    const [wx, wz] = ctx.alongX ? [w, vPos] : [vPos, w];
    const prevMax = ctx.access.prevRoofMaxY(wx, wz);
    if (prevMax < ctx.minY || prevMax > y || !ctx.access.inBounds(wx, y, wz)) break;
    ctx.valleyPut(wx, y, wz, state, null);
    ctx.cells.push([wx, y, wz]);
    backAbuttingColumn(ctx.access, wx, y, wz, ctx.minY, ctx.backing);
    if (prevMax === y) break;
  }
};

const abutStepY = (pitch: RoofOpInput['pitch'], level: number): number =>
  pitch === 'shallow' ? Math.floor(level / 2) : pitch === 'steep' ? level * 2 : level;

const extendAbuttingLevel = (
  ctx: AbutExtendCtx,
  level: number,
  minV: number,
  maxV: number,
  y: number,
): boolean => {
  const va = minV + level;
  const vb = maxV - level;
  const endPos = (v: number): readonly [number, number] =>
    ctx.alongX ? [ctx.uStart, v] : [v, ctx.uStart];
  if (va === vb) {
    const [ex, ez] = endPos(va);
    backAbuttingColumn(ctx.access, ex, y, ez, ctx.minY, ctx.backing);
    extendRidgeInward(ctx, va, y);
    return true;
  }
  const [ax, az] = endPos(va);
  const [bx, bz] = endPos(vb);
  backAbuttingColumn(ctx.access, ax, y, az, ctx.minY, ctx.backing);
  backAbuttingColumn(ctx.access, bx, y, bz, ctx.minY, ctx.backing);
  const useSlab = ctx.op.pitch === 'shallow' && level % 2 === 1;
  const sA = useSlab ? ctx.ridge.state : withStairFacing(ctx.stairState, ctx.fA);
  const sB = useSlab ? ctx.ridge.state : withStairFacing(ctx.stairState, ctx.fB);
  extendSlopeSideInward(ctx, va, y, sA);
  extendSlopeSideInward(ctx, vb, y, sB);
  return false;
};

const extendOneAbuttingEnd = (
  op: RoofOpInput,
  uStart: number,
  dir: number,
  min: IntVec3,
  max: IntVec3,
  valleyPut: VoxelSetter,
  resolve: StateResolver,
  owner: string,
  cells: IntVec3[],
): void => {
  const access = op.access;
  if (!access) return;
  const alongX = op.axis === 'x';
  const [minV, maxV] = alongX ? [min[2], max[2]] : [min[0], max[0]];
  const half = Math.ceil((maxV - minV + 1) / 2);
  const ctx: AbutExtendCtx = {
    access,
    op,
    uStart,
    dir,
    minY: min[1],
    alongX,
    backing: resolveSolidRoofBacking(op, resolve, owner),
    stairState: resolve(op.stair, owner, min).state,
    ridge: resolve(op.ridge, owner, min),
    fA: alongX ? 'south' : 'east',
    fB: alongX ? 'north' : 'west',
    valleyPut,
    cells,
  };
  for (let level = 0; level < half; level += 1) {
    const y = min[1] + abutStepY(op.pitch, level);
    if (y > max[1] || extendAbuttingLevel(ctx, level, minV, maxV, y)) break;
  }
};

const canExtendDormerAt = (
  access: RoofVoxelAccess,
  x: number,
  y: number,
  z: number,
  min: IntVec3,
  max: IntVec3,
): boolean =>
  x >= min[0] &&
  x <= max[0] &&
  z >= min[2] &&
  z <= max[2] &&
  access.inBounds(x, y, z) &&
  !access.isInsideRoom(x, y, z) &&
  access.readVoxel(x, y, z) === null;

/** Extends dormer cheeks and cap inward until meeting the main roof slope. */
export const extendDormerInward = (
  op: RoofOpInput,
  x: number,
  y: number,
  z: number,
  dy: number,
  dHeight: number,
  isEdge: boolean,
  alongX: boolean,
  sign: number,
  min: IntVec3,
  max: IntVec3,
  put: VoxelSetter,
  resolve: StateResolver,
  owner: string,
  sealDormerCell: (x: number, y: number, z: number, minY: number) => void,
): void => {
  sealDormerCell(x, y, z, min[1]);
  const access = op.access;
  if (!access || (dy !== dHeight && !isEdge)) return;
  const key = dy === dHeight ? op.ridge : (op.gable ?? op.ridge);
  for (let step = 1; step <= 3; step += 1) {
    const ix = alongX ? x : x + sign * step;
    const iz = alongX ? z + sign * step : z;
    if (!canExtendDormerAt(access, ix, y, iz, min, max)) break;
    const res = resolve(key, owner, [ix, y, iz]);
    put(ix, y, iz, res.state, res.assetAlias);
    sealDormerCell(ix, y, iz, min[1]);
  }
};

/** Extends abutting cross-gable ridges and slopes inward to close saddle pockets. */
export const extendAbuttingGables = (
  op: RoofOpInput,
  min: IntVec3,
  max: IntVec3,
  abut: AbuttingGableEnds,
  valleyPut: VoxelSetter,
  resolve: StateResolver,
  owner: string,
  cells: IntVec3[],
): void => {
  if (op.style !== 'gable' || (!abut.abutMin && !abut.abutMax)) return;
  const alongX = op.axis === 'x';
  const [minU, maxU] = alongX ? [min[0], max[0]] : [min[2], max[2]];
  if (abut.abutMin) extendOneAbuttingEnd(op, minU, -1, min, max, valleyPut, resolve, owner, cells);
  if (abut.abutMax) extendOneAbuttingEnd(op, maxU, 1, min, max, valleyPut, resolve, owner, cells);
};

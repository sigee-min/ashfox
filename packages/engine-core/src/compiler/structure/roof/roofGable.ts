import {
  type AbuttingGableEnds,
  emitArmoredBulkheadRoof,
  emitBattlementRing,
  emitCantileverRoof,
  emitFlatParapetRoof,
  emitHipPyramid,
  formOf,
  isStairOrSlab,
  makeEnv,
  pitchStepY,
  type RoofEmitResult,
  type RoofEnv,
  type RoofOpInput,
  withStairFacing,
} from './roofDeck';
import {
  createValleyRoofSetter,
  emitGableRakeSoffits,
  emitUnderEaves,
  resolveSolidRoofBacking,
} from './roofValley';
import { type DeckRoofStyle } from '../../../project/structure/contract';
import { type BlockState } from '../../../project/structure/block';
import type {
  CardinalFacing,
  IntVec3,
  RoofChimneySpec,
  RoofDormerSpec,
  RoofStyle,
} from '../../../project/structure/contract';
import type { StructureRoomMeta } from '../contract';
import { failEval } from '../spatial';
import { defaultBlock } from '../tiles';
import {
  emitSpireRoof,
  type RoofVoxelAccess,
  type StateResolver,
  type VoxelCarver,
  type VoxelSetter,
} from './roofDeck';

export type { RoofVoxelAccess, VoxelSetter };

// --- Abutting gables & dormers ---

const detectAbuttingGableEnds = (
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
  backing: BlockState,
): void => {
  for (let curY = y - 1; curY >= minY; curY -= 1) {
    if (!access.inBounds(x, curY, z) || access.isInsideRoom(x, curY, z)) break;
    const existing = access.readVoxel(x, curY, z);
    if (existing !== null && !isStairOrSlab(formOf(access, existing))) break;
    access.forcePut(x, curY, z, backing, null);
  }
};

const walkAbutInward = (
  env: RoofEnv,
  access: RoofVoxelAccess,
  uStart: number,
  dir: number,
  alongX: boolean,
  minY: number,
  backing: BlockState,
  vPos: number,
  y: number,
  state: BlockState,
  alias: string | null,
  isRidge: boolean,
): void => {
  for (let step = 1; step <= 12; step += 1) {
    const w = uStart + dir * step;
    const [wx, wz] = alongX ? [w, vPos] : [vPos, w];
    const prevMax = access.prevRoofMaxY(wx, wz);
    if (prevMax < minY || !access.inBounds(wx, y, wz)) break;
    if (isRidge ? access.readVoxel(wx, y, wz) !== null && prevMax >= y : prevMax > y) break;
    env.put(wx, y, wz, state, alias);
    backAbuttingColumn(access, wx, y, wz, minY, backing);
    if (!isRidge && prevMax === y) break;
  }
};

const extendAbutLevel = (
  env: RoofEnv,
  access: RoofVoxelAccess,
  uStart: number,
  dir: number,
  alongX: boolean,
  minY: number,
  backing: BlockState,
  stairState: BlockState,
  ridge: { readonly state: BlockState; readonly assetAlias: string | null },
  va: number,
  vb: number,
  y: number,
  level: number,
): boolean => {
  const [ax, az] = alongX ? [uStart, va] : [va, uStart];
  backAbuttingColumn(access, ax, y, az, minY, backing);
  if (va === vb) {
    walkAbutInward(
      env,
      access,
      uStart,
      dir,
      alongX,
      minY,
      backing,
      va,
      y,
      ridge.state,
      ridge.assetAlias,
      true,
    );
    return true;
  }
  const [bx, bz] = alongX ? [uStart, vb] : [vb, uStart];
  backAbuttingColumn(access, bx, y, bz, minY, backing);
  const useSlab = env.op.pitch === 'shallow' && level % 2 === 1;
  const [fA, fB]: readonly [CardinalFacing, CardinalFacing] = alongX
    ? ['south', 'north']
    : ['east', 'west'];
  walkAbutInward(
    env,
    access,
    uStart,
    dir,
    alongX,
    minY,
    backing,
    va,
    y,
    useSlab ? ridge.state : withStairFacing(stairState, fA),
    null,
    false,
  );
  walkAbutInward(
    env,
    access,
    uStart,
    dir,
    alongX,
    minY,
    backing,
    vb,
    y,
    useSlab ? ridge.state : withStairFacing(stairState, fB),
    null,
    false,
  );
  return false;
};

const extendOneAbuttingEnd = (
  env: RoofEnv,
  uStart: number,
  dir: number,
  min: IntVec3,
  max: IntVec3,
): void => {
  const access = env.op.access;
  if (!access) return;
  const alongX = env.op.axis === 'x';
  const [minV, maxV] = alongX ? [min[2], max[2]] : [min[0], max[0]];
  const half = Math.ceil((maxV - minV + 1) / 2);
  const backing = resolveSolidRoofBacking(env);
  const stairState = env.resolve(env.op.stair, env.owner, min).state;
  const ridge = env.resolve(env.op.ridge, env.owner, min);
  for (let level = 0; level < half; level += 1) {
    const y = min[1] + pitchStepY(env.op.pitch, level);
    if (y > max[1]) break;
    if (
      extendAbutLevel(
        env,
        access,
        uStart,
        dir,
        alongX,
        min[1],
        backing,
        stairState,
        ridge,
        minV + level,
        maxV - level,
        y,
        level,
      )
    )
      break;
  }
};

// --- Gable, dormer, chimney, and main entry ---

const emitGablePair = (
  env: RoofEnv,
  v: number,
  y: number,
  low: number,
  high: number,
  key: string,
  slab: boolean,
) => {
  const alongX = env.op.axis === 'x';
  const left: IntVec3 = alongX ? [v, y, low] : [low, y, v];
  if (low === high) {
    env.putKey(left[0], left[1], left[2], env.op.ridge);
    return;
  }
  const right: IntVec3 = alongX ? [v, y, high] : [high, y, v];
  const material = slab ? env.op.ridge : key;
  const a = env.resolve(material, env.owner, left).state;
  const b = env.resolve(material, env.owner, right).state;
  env.put(...left, slab ? a : withStairFacing(a, alongX ? 'south' : 'east'), null);
  env.put(...right, slab ? b : withStairFacing(b, alongX ? 'north' : 'west'), null);
};

const fillGableSpan = (
  env: RoofEnv,
  gablePut: VoxelSetter,
  fixed: number,
  y: number,
  a: number,
  b: number,
): void => {
  if (!env.op.gable) return;
  for (let i = a + 1; i <= b - 1; i += 1)
    env.putKey(
      env.op.axis === 'z' ? i : fixed,
      y,
      env.op.axis === 'z' ? fixed : i,
      env.op.gable,
      gablePut,
    );
};

const gableKeyAt = (
  op: RoofOpInput,
  abut: AbuttingGableEnds,
  fixed: number,
  minV: number,
  maxV: number,
): string =>
  (fixed === minV && !abut.abutMin) || (fixed === maxV && !abut.abutMax)
    ? (op.trim ?? op.stair)
    : op.stair;

const emitGableRow = (
  env: RoofEnv,
  min: IntVec3,
  max: IntVec3,
  abut: AbuttingGableEnds,
  gablePut: VoxelSetter,
  level: number,
  y: number,
): void => {
  const { op } = env;
  const [u, v] = op.axis === 'x' ? ([2, 0] as const) : ([0, 2] as const);
  const [low, high] = [min[u] + level, max[u] - level];
  const slab = op.pitch === 'shallow' && level % 2 === 1;
  const extra = op.pitch === 'steep' && y < max[1] && low < high;
  const off = op.battlement ? Math.max(0, op.overhang - 1) : op.overhang;
  const [front, back] = [Math.min(max[v], min[v] + off), Math.max(min[v], max[v] - off)];
  for (let fixed = min[v]; fixed <= max[v]; fixed += 1) {
    const key = gableKeyAt(op, abut, fixed, min[v], max[v]);
    emitGablePair(env, fixed, y, low, high, key, slab);
    if (extra) emitGablePair(env, fixed, y + 1, low, high, key, false);
    if (fixed !== front && fixed !== back) continue;
    fillGableSpan(env, gablePut, fixed, y, low, high);
    if (extra) fillGableSpan(env, gablePut, fixed, y + 1, low, high);
  }
};

const emitGable = (
  env: RoofEnv,
  min: IntVec3,
  max: IntVec3,
  abut: AbuttingGableEnds,
  gablePut: VoxelSetter,
): void => {
  const u = env.op.axis === 'x' ? 2 : 0;
  for (let level = 0; min[u] + level <= max[u] - level; level += 1) {
    const y = min[1] + pitchStepY(env.op.pitch, level);
    if (y > max[1]) break;
    emitGableRow(env, min, max, abut, gablePut, level, y);
  }
};

const extendDormerInward = (
  env: RoofEnv,
  x: number,
  y: number,
  z: number,
  alongX: boolean,
  sign: number,
  key: string,
  sealDormerCell: (x: number, y: number, z: number, minY: number) => void,
): void => {
  const { op, min, max } = env;
  const access = op.access;
  if (!access) return;
  for (let step = 1; step <= 3; step += 1) {
    const [ix, iz] = [alongX ? x : x + sign * step, alongX ? z + sign * step : z];
    const ok =
      ix >= min[0] &&
      ix <= max[0] &&
      iz >= min[2] &&
      iz <= max[2] &&
      access.inBounds(ix, y, iz) &&
      !access.isInsideRoom(ix, y, iz) &&
      access.readVoxel(ix, y, iz) === null;
    if (!ok) break;
    env.putKey(ix, y, iz, key);
    sealDormerCell(ix, y, iz, min[1]);
  }
};

const emitDormerCell = (
  env: RoofEnv,
  d: RoofDormerSpec,
  x: number,
  y: number,
  z: number,
  dy: number,
  isEdge: boolean,
  alongX: boolean,
  sign: number,
  carve: VoxelCarver,
  sealDormerCell: (x: number, y: number, z: number, minY: number) => void,
): void => {
  const { op, min } = env;
  const key = dy === d.height ? op.ridge : isEdge && d.width >= 3 ? (op.gable ?? op.ridge) : null;
  if (key !== null) {
    env.putKey(x, y, z, key);
    sealDormerCell(x, y, z, min[1]);
    if (dy === d.height || isEdge)
      extendDormerInward(env, x, y, z, alongX, sign, key, sealDormerCell);
    return;
  }
  if (d.windowBlock) {
    env.putKey(x, y, z, d.windowBlock);
    carve(alongX ? x : x + sign, y, alongX ? z + sign : z);
  } else carve(x, y, z);
};

const dormerDepth = (
  wall: CardinalFacing,
  min: IntVec3,
  max: IntVec3,
  overhang: number,
): number => {
  const base =
    wall === 'north' ? min[2] : wall === 'south' ? max[2] : wall === 'west' ? min[0] : max[0];
  return base + (wall === 'north' || wall === 'west' ? 1 : -1) * (overhang + 1);
};

const emitDormer = (
  env: RoofEnv,
  d: RoofDormerSpec,
  carve: VoxelCarver,
  sealDormerCell: (x: number, y: number, z: number, minY: number) => void,
): void => {
  const { op, min, max } = env;
  const alongX = d.wall === 'north' || d.wall === 'south';
  const centerU = Math.floor((alongX ? min[0] + max[0] : min[2] + max[2]) / 2) + d.offset;
  const startU = centerU - Math.floor(d.width / 2);
  const sign = d.wall === 'north' || d.wall === 'west' ? 1 : -1;
  const depth = dormerDepth(d.wall, min, max, op.overhang);
  for (let u = startU; u < startU + d.width; u += 1) {
    const isEdge = u === startU || u === startU + d.width - 1;
    for (let dy = 1; dy <= d.height; dy += 1) {
      emitDormerCell(
        env,
        d,
        alongX ? u : depth,
        min[1] + dy,
        alongX ? depth : u,
        dy,
        isEdge,
        alongX,
        sign,
        carve,
        sealDormerCell,
      );
    }
  }
};

const emitChimney = (
  env: RoofEnv,
  c: RoofChimneySpec,
  [cx, cz, baseY]: IntVec3,
  peakY: number,
): IntVec3 => {
  const topY = peakY + c.rise;
  for (let y = baseY; y <= topY; y += 1)
    for (let dx = 0; dx < c.width; dx += 1)
      for (let dz = 0; dz < c.width; dz += 1) env.putKey(cx + dx, y, cz + dz, c.block);
  if (c.cap)
    env.put(
      cx,
      topY + 1,
      cz,
      { ...defaultBlock(env.op.blocks, 'chimney_cap'), properties: { type: 'bottom' } },
      null,
    );
  return [cx, topY, cz];
};

const chimneyBounds = (
  c: RoofChimneySpec,
  min: IntVec3,
  max: IntVec3,
  rooms: ReadonlyMap<string, StructureRoomMeta>,
  owner: string,
): IntVec3 => {
  const room =
    c.room === undefined
      ? undefined
      : (rooms.get(c.room) ??
        failEval(owner, 'structure.unknown-room', `Unknown room "${c.room}"`));
  const [firstX, lastX] = [
    room ? room.from[0] + 1 : min[0] + 1,
    (room ? room.to[0] : max[0]) - c.width,
  ];
  const [firstZ, lastZ] = [
    room ? room.from[2] + 1 : min[2] + 1,
    (room ? room.to[2] : max[2]) - c.width,
  ];
  const cx =
    (c.corner === 'nw' || c.corner === 'sw'
      ? firstX
      : c.corner === 'center'
        ? Math.floor((firstX + lastX) / 2)
        : lastX) + c.offset[0];
  const cz =
    (c.corner === 'nw' || c.corner === 'ne'
      ? firstZ
      : c.corner === 'center'
        ? Math.floor((firstZ + lastZ) / 2)
        : lastZ) + c.offset[1];
  return [cx, cz, room ? room.from[1] + 1 : min[1]];
};

const DECK_EMITTERS: Readonly<Partial<Record<RoofStyle, (env: RoofEnv) => void>>> = {
  flat_parapet: emitFlatParapetRoof,
  cantilever: emitCantileverRoof,
  armored_bulkhead: emitArmoredBulkheadRoof,
} satisfies Record<DeckRoofStyle, (env: RoofEnv) => void>;

const emitSlopedBody = (env: RoofEnv, abut: AbuttingGableEnds, gablePut: VoxelSetter): void => {
  const { op, min, max } = env;
  const emitDeck = DECK_EMITTERS[op.style];
  if (emitDeck) return emitDeck(env);
  if (op.style === 'spire') {
    if (!op.access) throw new Error('Spire requires roof voxel access');
    return emitSpireRoof(env, op.access.blocks);
  }
  let sMin = min;
  let sMax = max;
  if (op.battlement && max[0] - min[0] >= 4 && max[2] - min[2] >= 4) {
    emitBattlementRing(env, false, op.gable ?? op.trim ?? op.ridge);
    sMin = [min[0] + 1, min[1] + 1, min[2] + 1];
    sMax = [max[0] - 1, max[1], max[2] - 1];
  }
  if (op.style === 'gable') {
    emitGable(env, sMin, sMax, abut, gablePut);
    const alongX = op.axis === 'x';
    const [minU, maxU] = alongX ? [sMin[0], sMax[0]] : [sMin[2], sMax[2]];
    if (abut.abutMin) extendOneAbuttingEnd(env, minU, -1, sMin, sMax);
    if (abut.abutMax) extendOneAbuttingEnd(env, maxU, 1, sMin, sMax);
  } else emitHipPyramid(env, sMin, sMax);
};

const resolveRoofBounds = (op: RoofOpInput, ownerPath: string, resolve: StateResolver) => {
  const min: IntVec3 = [
    Math.min(op.from[0], op.to[0]) - op.overhang,
    Math.min(op.from[1], op.to[1]),
    Math.min(op.from[2], op.to[2]) - op.overhang,
  ];
  const max: IntVec3 = [
    Math.max(op.from[0], op.to[0]) + op.overhang,
    Math.max(op.from[1], op.to[1]),
    Math.max(op.from[2], op.to[2]) + op.overhang,
  ];
  if (op.access && (!op.access.inBounds(...min) || !op.access.inBounds(max[0], min[1], max[2])))
    failEval(
      ownerPath,
      'structure.out-of-bounds',
      `Roof footprint (${min}) to (${max}) outside grid`,
    );
  resolve(op.stair, ownerPath, op.from);
  resolve(op.ridge, ownerPath, op.from);
  if (op.trim) resolve(op.trim, ownerPath, op.from);
  if (op.gable) resolve(op.gable, ownerPath, op.from);
  return { min, max };
};

const makeRoofWriter =
  (op: RoofOpInput, put: VoxelSetter, kind: 'roof' | 'gable' | 'soffit'): VoxelSetter =>
  (x, y, z, state, alias) => {
    if (kind === 'soffit' && (op.access ? !op.access.inBounds(x, y, z) : y < 0)) return;
    if (!op.access || op.access.canPlace(x, y, z, kind)) put(x, y, z, state, alias);
  };

export const emitRoof = (
  op: RoofOpInput,
  rooms: ReadonlyMap<string, StructureRoomMeta>,
  put: VoxelSetter,
  carve: VoxelCarver,
  resolve: StateResolver,
  ownerPath: string,
): RoofEmitResult => {
  const { min, max } = resolveRoofBounds(op, ownerPath, resolve);
  const chimneys = op.chimneys?.map((c) => ({
    c,
    bounds: chimneyBounds(c, min, max, rooms, ownerPath),
  }));
  const roofPut = makeRoofWriter(op, put, 'roof');
  const gablePut = makeRoofWriter(op, put, 'gable');
  const soffitPut = makeRoofWriter(op, put, 'soffit');
  const abut = detectAbuttingGableEnds(op, min, max);
  const baseEnv = makeEnv(op, min, max, ownerPath, resolve, put);
  const valley = createValleyRoofSetter(baseEnv, roofPut);
  let peakY = min[1];
  const trackPeak: VoxelSetter = (x, y, z, state, alias) => {
    peakY = Math.max(peakY, y);
    valley.put(x, y, z, state, alias);
  };
  emitSlopedBody(makeEnv(op, min, max, ownerPath, resolve, trackPeak), abut, gablePut);
  valley.sealValleys(min[1]);
  emitUnderEaves(baseEnv, soffitPut);
  emitGableRakeSoffits(baseEnv, soffitPut, abut);
  for (const d of op.dormers ?? []) emitDormer(baseEnv, d, carve, valley.sealDormerCell);
  const chimneyTops =
    chimneys?.map(({ c, bounds }) => emitChimney(baseEnv, c, bounds, peakY)) ?? [];
  return {
    min,
    max,
    hasTrim: Boolean(op.trim),
    dormerCount: op.dormers?.length ?? 0,
    chimneyCount: chimneyTops.length,
    chimneyTops,
    peakY,
  };
};

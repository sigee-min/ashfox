import {
  type AbuttingGableEnds,
  formOf,
  isBottomRoofBlock,
  isStairOrSlab,
  isTopStair,
  pitchStepY,
  type RoofEnv,
  type RoofOpInput,
  toTopSlab,
  type VoxelSetter,
  withStairFacing,
} from './roofDeck';
import { defaultBlock } from '../tiles';
import { stateParts, type BlockState } from '../../../project/structure/block';
import type { CardinalFacing, IntVec3 } from '../../../project/structure/contract';
import { withBlockProperties } from '../../../project/structure/state';
import { DIRS4, readFacing, TURN_LEFT, TURN_RIGHT } from '../spatial';
import { type RoofVoxelAccess } from './roofDeck';

// --- Valley mitering, backing, and under-eave soffits ---

export const resolveSolidRoofBacking = (env: RoofEnv): BlockState => {
  const { op, resolve, owner } = env;
  const derived = resolve(op.stair, owner, op.from).definition?.backing;
  if (derived) return { block: derived };
  if (op.gable) {
    const gableState = resolve(op.gable, owner, op.from);
    if (!isStairOrSlab(gableState.definition?.form)) return gableState.state;
  }
  const ridgeState = resolve(op.ridge, owner, op.from);
  return isStairOrSlab(ridgeState.definition?.form)
    ? defaultBlock(op.blocks, 'valley_plank')
    : ridgeState.state;
};

const miterOrthogonalStair = (
  access: RoofVoxelAccess,
  existing: BlockState,
  incoming: BlockState,
  mainStairName: string,
): BlockState | null => {
  const a = stateParts(existing);
  const b = stateParts(incoming);
  if (formOf(access, existing) !== 'stair' || formOf(access, incoming) !== 'stair') return null;
  if ((a.properties.half ?? 'bottom') !== (b.properties.half ?? 'bottom')) return null;
  const f1 = readFacing(a.properties);
  const f2 = readFacing(b.properties);
  const shape = f2 === TURN_LEFT[f1] ? 'inner_left' : f2 === TURN_RIGHT[f1] ? 'inner_right' : null;
  if (!shape) return null;
  const base =
    b.name === mainStairName && a.name !== mainStairName
      ? { ...existing, block: b.name }
      : existing;
  return withBlockProperties(base, { shape });
};

type Junction = readonly [number, number, number, number];

const priorMask = (access: RoofVoxelAccess, x: number, z: number, prevMax: number) => {
  let mask = Number.isFinite(prevMax) ? 1 : 0;
  for (let i = 0; i < DIRS4.length; i++) {
    const [dx, dz] = DIRS4[i]!;
    if (Number.isFinite(access.prevRoofMaxY(x + dx, z + dz))) mask |= 2 << i;
  }
  return mask;
};

const backCellBelow = (
  access: RoofVoxelAccess,
  backing: BlockState,
  x: number,
  y: number,
  z: number,
  minY: number,
): void => {
  if (!access.inBounds(x, y - 1, z) || access.isInsideRoom(x, y - 1, z)) return;
  const below = access.readVoxel(x, y - 1, z);
  if (y - 1 < minY) {
    if (below === null && DIRS4.some(([dx, dz]) => access.prevRoofMaxY(x + dx, z + dz) >= y - 1))
      access.forcePut(x, y - 1, z, backing, null);
    return;
  }
  if (below === null || isStairOrSlab(formOf(access, below)))
    access.forcePut(x, y - 1, z, backing, null);
};

const isValleyJunctionCell = (
  access: RoofVoxelAccess,
  x: number,
  y: number,
  z: number,
): boolean => {
  const cur = access.readVoxel(x, y, z);
  if (!cur || !isBottomRoofBlock(access, cur) || formOf(access, cur) !== 'stair') return false;
  const f = readFacing(stateParts(cur).properties);
  for (const [dx, dz] of DIRS4) {
    const nb = access.readVoxel(x + dx, y, z + dz);
    if (!nb || formOf(access, nb) !== 'stair') continue;
    const np = stateParts(nb).properties;
    const nf = readFacing(np);
    if (np.half !== 'top' && (nf === TURN_LEFT[f] || nf === TURN_RIGHT[f])) return true;
  }
  return false;
};

interface ValleyState {
  readonly access: RoofVoxelAccess;
  readonly roofPut: VoxelSetter;
  readonly backing: BlockState;
  readonly mainStairName: string;
  readonly valleyMiters: IntVec3[];
  readonly junctions: Junction[];
}

const handleValleySameLevel = (
  vs: ValleyState,
  x: number,
  y: number,
  z: number,
  state: BlockState,
  alias: string | null,
): boolean => {
  const existing = vs.access.readVoxel(x, y, z);
  if (!existing) return false;
  const miter = miterOrthogonalStair(vs.access, existing, state, vs.mainStairName);
  if (miter) {
    vs.access.forcePut(x, y, z, miter, null);
    vs.valleyMiters.push([x, y, z]);
    return true;
  }
  if (
    isTopStair(vs.access, existing) &&
    isBottomRoofBlock(vs.access, state) &&
    !vs.access.isInsideRoom(x, y, z)
  ) {
    vs.access.forcePut(x, y, z, state, alias);
    return true;
  }
  return false;
};

const sealLowerOverlap = (
  vs: ValleyState,
  x: number,
  y: number,
  z: number,
  prevMax: number,
): void => {
  if (prevMax !== y + 1 || vs.access.isInsideRoom(x, y, z)) return;
  const cur = vs.access.readVoxel(x, y, z);
  const above = vs.access.readVoxel(x, y + 1, z);
  if (above && isBottomRoofBlock(vs.access, above) && (cur === null || isTopStair(vs.access, cur)))
    vs.access.forcePut(x, y, z, vs.backing, null);
};

const putValleyAware = (
  vs: ValleyState,
  x: number,
  y: number,
  z: number,
  state: BlockState,
  alias: string | null,
): void => {
  const prevMax = vs.access.prevRoofMaxY(x, z);
  if (prevMax <= y) {
    const mask = priorMask(vs.access, x, z, prevMax);
    if (mask) vs.junctions.push([x, y, z, mask]);
  }
  if (prevMax === y && handleValleySameLevel(vs, x, y, z, state, alias)) return;
  if (Number.isFinite(prevMax) && prevMax < y) {
    vs.roofPut(x, y, z, state, alias);
    const prevState = vs.access.readVoxel(x, prevMax, z);
    if (
      prevState &&
      isStairOrSlab(formOf(vs.access, prevState)) &&
      !vs.access.isInsideRoom(x, prevMax, z)
    )
      vs.access.forcePut(x, prevMax, z, vs.backing, null);
    return;
  }
  if (prevMax > y) {
    sealLowerOverlap(vs, x, y, z, prevMax);
    return;
  }
  vs.roofPut(x, y, z, state, alias);
};

const sealValleyCorners = (vs: ValleyState, minY: number): void => {
  for (const [vx, vy, vz] of vs.valleyMiters)
    backCellBelow(vs.access, vs.backing, vx, vy, vz, minY);
  const seal = (x: number, y: number, z: number) => {
    if (isValleyJunctionCell(vs.access, x, y, z))
      backCellBelow(vs.access, vs.backing, x, y, z, minY);
  };
  for (const [x, y, z, mask] of vs.junctions) {
    if (mask & 1) seal(x, y, z);
    for (let i = 0; i < DIRS4.length; i++) {
      if (!(mask & (2 << i))) continue;
      const [dx, dz] = DIRS4[i]!;
      seal(x + dx, y, z + dz);
    }
  }
};

export const createValleyRoofSetter = (env: RoofEnv, roofPut: VoxelSetter) => {
  const access = env.op.access;
  if (!access || (env.op.style !== 'gable' && env.op.style !== 'hip')) {
    return { put: roofPut, sealValleys: () => undefined, sealDormerCell: () => undefined };
  }
  const vs: ValleyState = {
    access,
    roofPut,
    backing: resolveSolidRoofBacking(env),
    mainStairName: env.resolve(env.op.stair, env.owner, env.op.from).state.block,
    valleyMiters: [],
    junctions: [],
  };
  return {
    put: (x: number, y: number, z: number, s: BlockState, a: string | null) =>
      putValleyAware(vs, x, y, z, s, a),
    sealValleys: (minY: number) => sealValleyCorners(vs, minY),
    sealDormerCell: (x: number, y: number, z: number, minY: number) => {
      if (y - 1 < minY || access.isInsideRoom(x, y - 1, z)) return;
      const below = access.readVoxel(x, y - 1, z);
      if (below && isStairOrSlab(formOf(access, below)))
        access.forcePut(x, y - 1, z, vs.backing, null);
    },
  };
};

const emitEaveSoffit = (
  env: RoofEnv,
  put: VoxelSetter,
  key: string,
  x: number,
  ey: number,
  z: number,
  facing: CardinalFacing,
): void => {
  const { state, definition } = env.resolve(key, env.owner, [x, ey, z]);
  put(x, ey, z, definition?.form === 'stair' ? withStairFacing(state, facing, 'top') : state, null);
};

export const emitUnderEaves = (env: RoofEnv, put: VoxelSetter): void => {
  const { op, min, max } = env;
  if (
    !op.underEave ||
    op.style === 'flat_parapet' ||
    (op.style === 'cantilever' && op.overhang === 0)
  )
    return;
  const ey = min[1] - 1;
  const key = op.trim ?? op.stair;
  if (op.style !== 'gable' || op.axis === 'z') {
    const inset = op.style === 'gable' ? 0 : 1;
    for (let z = min[2] + inset; z <= max[2] - inset; z += 1) {
      emitEaveSoffit(env, put, key, min[0], ey, z, 'east');
      emitEaveSoffit(env, put, key, max[0], ey, z, 'west');
    }
  }
  if (op.style !== 'gable' || op.axis === 'x') {
    for (let x = min[0]; x <= max[0]; x += 1) {
      emitEaveSoffit(env, put, key, x, ey, min[2], 'south');
      emitEaveSoffit(env, put, key, x, ey, max[2], 'north');
    }
  }
};

const emitRakeLevel = (
  op: RoofOpInput,
  put: VoxelSetter,
  u: number,
  y: number,
  a: number,
  b: number,
  level: number,
  stairState: BlockState,
  topRidge: BlockState | null,
): boolean => {
  const alongX = op.axis === 'x';
  const place = (v: number, s: BlockState) => put(alongX ? u : v, y - 1, alongX ? v : u, s, null);
  if (a === b) {
    if (topRidge) place(a, topRidge);
    return true;
  }
  if (op.pitch === 'shallow' && level % 2 === 1) {
    if (topRidge) {
      place(a, topRidge);
      place(b, topRidge);
    }
    return false;
  }
  place(a, withStairFacing(stairState, alongX ? 'north' : 'west', 'top'));
  place(b, withStairFacing(stairState, alongX ? 'south' : 'east', 'top'));
  return false;
};

const emitRakeSlice = (
  op: RoofOpInput,
  put: VoxelSetter,
  u: number,
  minY: number,
  maxY: number,
  minV: number,
  maxV: number,
  stairState: BlockState,
  topRidge: BlockState | null,
): void => {
  const half = Math.ceil((maxV - minV + 1) / 2);
  for (let level = 1; level < half; level += 1) {
    const y = minY + pitchStepY(op.pitch, level);
    if (y > maxY) break;
    if (emitRakeLevel(op, put, u, y, minV + level, maxV - level, level, stairState, topRidge))
      break;
  }
};

export const emitGableRakeSoffits = (
  env: RoofEnv,
  put: VoxelSetter,
  abut: AbuttingGableEnds,
): void => {
  const { op, min, max } = env;
  if (!op.underEave || op.style !== 'gable' || op.overhang <= 0) return;
  const gableOffset = op.battlement ? Math.max(0, op.overhang - 1) : op.overhang;
  const alongX = op.axis === 'x';
  const [minU, maxU] = alongX ? [min[0], max[0]] : [min[2], max[2]];
  const [minV, maxV] = alongX ? [min[2], max[2]] : [min[0], max[0]];
  const [leftGable, rightGable] = [
    Math.min(maxU, minU + gableOffset),
    Math.max(minU, maxU - gableOffset),
  ];
  const stairState = env.resolve(op.trim ?? op.stair, env.owner, min).state;
  const ridge = env.resolve(op.ridge, env.owner, min);
  const topRidge = ridge.definition?.form === 'slab' ? toTopSlab(ridge.state) : null;
  for (let u = minU; u <= maxU; u += 1) {
    if ((u < leftGable && !abut.abutMin) || (u > rightGable && !abut.abutMax))
      emitRakeSlice(op, put, u, min[1], max[1], minV, maxV, stairState, topRidge);
  }
};

import { defaultBlock } from '../tiles/catalog';
import type { BlockState } from '../../../project/structure/block';
import { stateParts } from '../../../project/structure/block';
import type { CardinalFacing, IntVec3 } from '../../../project/structure/contract';
import { withBlockProperties } from '../../../project/structure/state';
import { DIRS4, TURN_LEFT, TURN_RIGHT, readFacing } from '../gridQuery';

import { withStairFacing } from '../ops/octagon';
import type {
  AbuttingGableEnds,
  RoofOpInput,
  RoofVoxelAccess,
  StateResolver,
  VoxelSetter,
} from './roofTypes';

import { formOf, isStairOrSlab } from './blockShape';
import { pitchStepY } from './roofPitch';

const isBottomRoofBlock = (access: RoofVoxelAccess, state: BlockState): boolean => {
  if (formOf(access, state) === 'stair') return state.half !== 'top';
  return formOf(access, state) === 'slab' && state.properties?.type !== 'top';
};

const isTopStair = (access: RoofVoxelAccess, state: BlockState): boolean => {
  return formOf(access, state) === 'stair' && state.half === 'top';
};

const isOrthogonalFacing = (a: CardinalFacing, b: CardinalFacing): boolean =>
  b === TURN_LEFT[a] || b === TURN_RIGHT[a];

/** Resolves a full opaque backing block matching the roof material. */
export const resolveSolidRoofBacking = (
  op: RoofOpInput,
  resolve: StateResolver,
  ownerPath: string,
): BlockState => {
  const derived = resolve(op.stair, ownerPath, op.from).definition?.backing;
  if (derived) return { block: derived };
  if (op.gable) {
    const gableState = resolve(op.gable, ownerPath, op.from);
    if (!isStairOrSlab(gableState.definition?.form)) return gableState.state;
  }
  const ridgeState = resolve(op.ridge, ownerPath, op.from);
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

const handleSameLevel = (
  access: RoofVoxelAccess,
  x: number,
  y: number,
  z: number,
  state: BlockState,
  alias: string | null,
  mainStairName: string,
  valleyMiters: IntVec3[],
): boolean => {
  const existing = access.readVoxel(x, y, z);
  if (!existing) return false;
  const miter = miterOrthogonalStair(access, existing, state, mainStairName);
  if (miter) {
    access.forcePut(x, y, z, miter, null);
    valleyMiters.push([x, y, z]);
    return true;
  }
  if (
    isTopStair(access, existing) &&
    isBottomRoofBlock(access, state) &&
    !access.isInsideRoom(x, y, z)
  ) {
    access.forcePut(x, y, z, state, alias);
    return true;
  }
  return false;
};

const sealBuriedLower = (
  access: RoofVoxelAccess,
  x: number,
  y: number,
  z: number,
  backing: BlockState,
): void => {
  const prevState = access.readVoxel(x, y, z);
  if (prevState && isStairOrSlab(formOf(access, prevState)) && !access.isInsideRoom(x, y, z)) {
    access.forcePut(x, y, z, backing, null);
  }
};

const sealLowerOverlap = (
  access: RoofVoxelAccess,
  x: number,
  y: number,
  z: number,
  prevMax: number,
  backing: BlockState,
): void => {
  if (prevMax !== y + 1 || access.isInsideRoom(x, y, z)) return;
  const cur = access.readVoxel(x, y, z);
  const above = access.readVoxel(x, y + 1, z);
  if (above && isBottomRoofBlock(access, above) && (cur === null || isTopStair(access, cur))) {
    access.forcePut(x, y, z, backing, null);
  }
};

// Preserve the original seal order without retaining a triple for every neighbor.
type Junction = readonly [number, number, number, number];
const priorMask = (access: RoofVoxelAccess, x: number, z: number, prevMax: number) => {
  let mask = Number.isFinite(prevMax) ? 1 : 0;
  for (let i = 0; i < DIRS4.length; i++) {
    const [dx, dz] = DIRS4[i]!;
    if (Number.isFinite(access.prevRoofMaxY(x + dx, z + dz))) mask |= 2 << i;
  }
  return mask;
};

const putValleyAware = (
  access: RoofVoxelAccess,
  roofPut: VoxelSetter,
  backing: BlockState,
  mainStairName: string,
  valleyMiters: IntVec3[],
  junctions: Junction[],
  x: number,
  y: number,
  z: number,
  state: BlockState,
  alias: string | null,
): void => {
  const prevMax = access.prevRoofMaxY(x, z);
  if (prevMax <= y) {
    const mask = priorMask(access, x, z, prevMax);
    if (mask) junctions.push([x, y, z, mask]);
  }
  if (
    prevMax === y &&
    handleSameLevel(access, x, y, z, state, alias, mainStairName, valleyMiters)
  ) {
    return;
  }
  if (Number.isFinite(prevMax) && prevMax < y) {
    roofPut(x, y, z, state, alias);
    sealBuriedLower(access, x, prevMax, z, backing);
    return;
  }
  if (prevMax > y) {
    sealLowerOverlap(access, x, y, z, prevMax, backing);
    return;
  }
  roofPut(x, y, z, state, alias);
};

const hasAdjacentPriorRoofAt = (
  access: RoofVoxelAccess,
  x: number,
  y: number,
  z: number,
): boolean => DIRS4.some(([dx, dz]) => access.prevRoofMaxY(x + dx, z + dz) >= y);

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
    if (below === null && hasAdjacentPriorRoofAt(access, x, y - 1, z)) {
      access.forcePut(x, y - 1, z, backing, null);
    }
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
  if (!cur || !isBottomRoofBlock(access, cur) || formOf(access, cur) !== 'stair') {
    return false;
  }
  const f = readFacing(stateParts(cur).properties);
  for (const [dx, dz] of DIRS4) {
    const nb = access.readVoxel(x + dx, y, z + dz);
    if (!nb || formOf(access, nb) !== 'stair') continue;
    const np = stateParts(nb).properties;
    if (np.half !== 'top' && isOrthogonalFacing(f, readFacing(np))) return true;
  }
  return false;
};

const sealValleyCorners = (
  access: RoofVoxelAccess,
  backing: BlockState,
  valleyMiters: readonly IntVec3[],
  junctions: readonly Junction[],
  minY: number,
): void => {
  for (const [vx, vy, vz] of valleyMiters) backCellBelow(access, backing, vx, vy, vz, minY);
  const seal = (x: number, y: number, z: number) => {
    if (isValleyJunctionCell(access, x, y, z)) backCellBelow(access, backing, x, y, z, minY);
  };
  for (const [x, y, z, mask] of junctions) {
    if (mask & 1) seal(x, y, z);
    for (let i = 0; i < DIRS4.length; i++) {
      if (!(mask & (2 << i))) continue;
      const [dx, dz] = DIRS4[i]!;
      seal(x + dx, y, z + dz);
    }
  }
};

/** Wraps roof voxel emission to promote valley miters and seal buried stair pockets. */
export const createValleyRoofSetter = (
  op: RoofOpInput,
  roofPut: VoxelSetter,
  resolve: StateResolver,
  ownerPath: string,
): {
  readonly put: VoxelSetter;
  readonly sealValleys: (minY: number) => void;
  readonly sealDormerCell: (x: number, y: number, z: number, minY: number) => void;
} => {
  const access = op.access;
  const sloped = op.style === 'gable' || op.style === 'hip';
  if (!access || !sloped) {
    return {
      put: roofPut,
      sealValleys: () => undefined,
      sealDormerCell: () => undefined,
    };
  }
  const backing = resolveSolidRoofBacking(op, resolve, ownerPath);
  const mainStairName = resolve(op.stair, ownerPath, op.from).state.block;
  const valleyMiters: IntVec3[] = [];
  const junctions: Junction[] = [];
  return {
    put: (x, y, z, state, alias) =>
      putValleyAware(
        access,
        roofPut,
        backing,
        mainStairName,
        valleyMiters,
        junctions,
        x,
        y,
        z,
        state,
        alias,
      ),
    sealValleys: (minY) => sealValleyCorners(access, backing, valleyMiters, junctions, minY),
    sealDormerCell: (x, y, z, minY) => {
      if (y - 1 < minY || access.isInsideRoom(x, y - 1, z)) return;
      const below = access.readVoxel(x, y - 1, z);
      if (below && isStairOrSlab(formOf(access, below)))
        access.forcePut(x, y - 1, z, backing, null);
    },
  };
};

const toTopSlab = (state: BlockState): BlockState | null => {
  return { ...state, properties: { ...state.properties, type: 'top' } };
};

const emitRakeColumnPair = (
  u: number,
  y: number,
  a: number,
  b: number,
  axis: 'x' | 'z',
  level: number,
  op: RoofOpInput,
  stairState: BlockState,
  topRidge: BlockState | null,
  soffitPut: VoxelSetter,
): boolean => {
  const place = (v: number, s: BlockState) =>
    soffitPut(axis === 'x' ? u : v, y - 1, axis === 'x' ? v : u, s, null);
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
  const fA: CardinalFacing = axis === 'x' ? 'north' : 'west';
  const fB: CardinalFacing = axis === 'x' ? 'south' : 'east';
  place(a, withStairFacing(stairState, fA, 'top'));
  place(b, withStairFacing(stairState, fB, 'top'));
  return false;
};

const visitEaveEdges = (
  op: RoofOpInput,
  min: IntVec3,
  max: IntVec3,
  place: (x: number, z: number, facing: CardinalFacing) => void,
): void => {
  if (op.style !== 'gable' || op.axis === 'z') {
    // The north and south edges own shared corners. A soffit cannot overwrite another.
    const inset = op.style === 'gable' ? 0 : 1;
    for (let z = min[2] + inset; z <= max[2] - inset; z += 1) {
      place(min[0], z, 'east');
      place(max[0], z, 'west');
    }
  }
  if (op.style !== 'gable' || op.axis === 'x') {
    for (let x = min[0]; x <= max[0]; x += 1) {
      place(x, min[2], 'south');
      place(x, max[2], 'north');
    }
  }
};

/** Orient stair soffits inward and preserve other under-eave materials. */
export const emitUnderEaves = (
  op: RoofOpInput,
  min: IntVec3,
  max: IntVec3,
  put: VoxelSetter,
  resolve: StateResolver,
  owner: string,
): void => {
  if (!op.underEave || op.style === 'flat_parapet') return;
  if (op.style === 'cantilever' && op.overhang === 0) return;
  const ey = min[1] - 1;
  const key = op.trim ?? op.stair;
  const place = (x: number, z: number, facing: CardinalFacing): void => {
    const { state, definition } = resolve(key, owner, [x, ey, z]);
    const soffit = definition?.form === 'stair' ? withStairFacing(state, facing, 'top') : state;
    put(x, ey, z, soffit, null);
  };
  visitEaveEdges(op, min, max, place);
};

const emitRakeSlice = (
  u: number,
  minY: number,
  maxY: number,
  minV: number,
  maxV: number,
  half: number,
  op: RoofOpInput,
  stairState: BlockState,
  topRidge: BlockState | null,
  soffitPut: VoxelSetter,
): void => {
  for (let level = 1; level < half; level += 1) {
    const y = minY + pitchStepY(op.pitch, level);
    if (y > maxY) break;
    if (
      emitRakeColumnPair(
        u,
        y,
        minV + level,
        maxV - level,
        op.axis,
        level,
        op,
        stairState,
        topRidge,
        soffitPut,
      )
    ) {
      break;
    }
  }
};

/** Emits inverted half=top soffit stairs under sloped gable overhangs. */
export const emitGableRakeSoffits = (
  op: RoofOpInput,
  min: IntVec3,
  max: IntVec3,
  put: VoxelSetter,
  resolve: StateResolver,
  ownerPath: string,
  abut: AbuttingGableEnds,
): void => {
  if (!op.underEave || op.style !== 'gable' || op.overhang <= 0) return;
  const gableOffset = op.battlement ? Math.max(0, op.overhang - 1) : op.overhang;
  const alongX = op.axis === 'x';
  const [minU, maxU] = alongX ? [min[0], max[0]] : [min[2], max[2]];
  const [minV, maxV] = alongX ? [min[2], max[2]] : [min[0], max[0]];
  const leftGable = Math.min(maxU, minU + gableOffset);
  const rightGable = Math.max(minU, maxU - gableOffset);
  const stairState = resolve(op.trim ?? op.stair, ownerPath, min).state;
  const ridge = resolve(op.ridge, ownerPath, min);
  const topRidge = ridge.definition?.form === 'slab' ? toTopSlab(ridge.state) : null;
  const half = Math.ceil((maxV - minV + 1) / 2);
  for (let u = minU; u <= maxU; u += 1) {
    const isLeftOverhang = u < leftGable && !abut.abutMin;
    const isRightOverhang = u > rightGable && !abut.abutMax;
    if (isLeftOverhang || isRightOverhang) {
      emitRakeSlice(u, min[1], max[1], minV, maxV, half, op, stairState, topRidge, put);
    }
  }
};

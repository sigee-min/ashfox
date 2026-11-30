import type { CardinalFacing, IntVec3 } from '../../project/structure/contract';
import {
  formatBlockState,
  parseBlockState,
  withBlockProperties,
} from '../../project/structure/state';
import { withStairFacing } from './octagon';
import type { RoofOpInput, RoofVoxelAccess, StateResolver, VoxelSetter } from './roofTypes';

export type { RoofVoxelAccess } from './roofTypes';

const TURN_LEFT: Readonly<Record<CardinalFacing, CardinalFacing>> = {
  north: 'west',
  west: 'south',
  south: 'east',
  east: 'north',
};

const TURN_RIGHT: Readonly<Record<CardinalFacing, CardinalFacing>> = {
  north: 'east',
  east: 'south',
  south: 'west',
  west: 'north',
};

const CARDINAL_OFFSETS: readonly [number, number][] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

const readFacing = (props: Readonly<Record<string, string>>): CardinalFacing => {
  const f = props.facing;
  return f === 'south' || f === 'east' || f === 'west' ? f : 'north';
};

const isStairOrSlab = (state: string): boolean => {
  const name = parseBlockState(state).name;
  return name.endsWith('_stairs') || name.endsWith('_slab');
};

const isBottomRoofBlock = (state: string): boolean => {
  const parsed = parseBlockState(state);
  if (parsed.name.endsWith('_stairs')) return parsed.properties.half !== 'top';
  return parsed.name.endsWith('_slab') && parsed.properties.type !== 'top';
};

const isTopStair = (state: string): boolean => {
  const parsed = parseBlockState(state);
  return parsed.name.endsWith('_stairs') && parsed.properties.half === 'top';
};

const isOrthogonalFacing = (a: CardinalFacing, b: CardinalFacing): boolean =>
  b === TURN_LEFT[a] || b === TURN_RIGHT[a];

const STAIR_TO_SOLID_SUFFIXES: readonly [string, string][] = [
  ['_brick_stairs', '_bricks'],
  ['_tile_stairs', '_tiles'],
  ['brick_stairs', 'bricks'],
  ['oak_stairs', 'oak_planks'],
  ['spruce_stairs', 'spruce_planks'],
  ['birch_stairs', 'birch_planks'],
  ['cherry_stairs', 'cherry_planks'],
  ['jungle_stairs', 'jungle_planks'],
  ['acacia_stairs', 'acacia_planks'],
  ['mangrove_stairs', 'mangrove_planks'],
  ['bamboo_stairs', 'bamboo_planks'],
  ['crimson_stairs', 'crimson_planks'],
  ['warped_stairs', 'warped_planks'],
  ['_stairs', ''],
];

const deriveSolidFromStair = (stairState: string): string | null => {
  const name = parseBlockState(stairState).name;
  if (!name.endsWith('_stairs')) return null;
  for (const [suffix, rep] of STAIR_TO_SOLID_SUFFIXES) {
    if (name.endsWith(suffix)) return `${name.slice(0, -suffix.length)}${rep}`;
  }
  return null;
};

/** Resolves a full opaque backing block matching the roof material. */
export const resolveSolidRoofBacking = (
  op: RoofOpInput,
  resolve: StateResolver,
  ownerPath: string,
): string => {
  const stairState = resolve(op.stair, ownerPath, op.from).state;
  const derived = deriveSolidFromStair(stairState);
  if (derived) return derived;
  if (op.gable) {
    const gableState = resolve(op.gable, ownerPath, op.from).state;
    if (!isStairOrSlab(gableState)) return gableState;
  }
  const ridgeState = resolve(op.ridge, ownerPath, op.from).state;
  return isStairOrSlab(ridgeState) ? 'minecraft:spruce_planks' : ridgeState;
};

const miterOrthogonalStair = (
  existing: string,
  incoming: string,
  mainStairName: string,
): string | null => {
  const a = parseBlockState(existing);
  const b = parseBlockState(incoming);
  if (!a.name.endsWith('_stairs') || !b.name.endsWith('_stairs')) return null;
  if ((a.properties.half ?? 'bottom') !== (b.properties.half ?? 'bottom')) return null;
  const f1 = readFacing(a.properties);
  const f2 = readFacing(b.properties);
  const shape = f2 === TURN_LEFT[f1] ? 'inner_left' : f2 === TURN_RIGHT[f1] ? 'inner_right' : null;
  if (!shape) return null;
  const base =
    b.name === mainStairName && a.name !== mainStairName
      ? formatBlockState({ name: b.name, properties: a.properties })
      : existing;
  return withBlockProperties(base, { shape });
};

const handleSameLevel = (
  access: RoofVoxelAccess,
  x: number,
  y: number,
  z: number,
  state: string,
  alias: string | null,
  mainStairName: string,
  valleyMiters: IntVec3[],
): boolean => {
  const existing = access.readVoxel(x, y, z);
  if (!existing) return false;
  const miter = miterOrthogonalStair(existing, state, mainStairName);
  if (miter) {
    access.forcePut(x, y, z, miter, null);
    valleyMiters.push([x, y, z]);
    return true;
  }
  if (isTopStair(existing) && isBottomRoofBlock(state) && !access.isInsideRoom(x, y, z)) {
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
  backing: string,
): void => {
  const prevState = access.readVoxel(x, y, z);
  if (prevState && isStairOrSlab(prevState) && !access.isInsideRoom(x, y, z)) {
    access.forcePut(x, y, z, backing, null);
  }
};

const sealLowerOverlap = (
  access: RoofVoxelAccess,
  x: number,
  y: number,
  z: number,
  prevMax: number,
  backing: string,
): void => {
  if (prevMax !== y + 1 || access.isInsideRoom(x, y, z)) return;
  const cur = access.readVoxel(x, y, z);
  const above = access.readVoxel(x, y + 1, z);
  if (above && isBottomRoofBlock(above) && (cur === null || isTopStair(cur))) {
    access.forcePut(x, y, z, backing, null);
  }
};

const putValleyAware = (
  access: RoofVoxelAccess,
  roofPut: VoxelSetter,
  backing: string,
  mainStairName: string,
  valleyMiters: IntVec3[],
  placed: IntVec3[],
  x: number,
  y: number,
  z: number,
  state: string,
  alias: string | null,
): void => {
  const prevMax = access.prevRoofMaxY(x, z);
  if (
    prevMax === y &&
    handleSameLevel(access, x, y, z, state, alias, mainStairName, valleyMiters)
  ) {
    placed.push([x, y, z]);
    return;
  }
  if (prevMax >= 0 && prevMax < y) {
    roofPut(x, y, z, state, alias);
    placed.push([x, y, z]);
    sealBuriedLower(access, x, prevMax, z, backing);
    return;
  }
  if (prevMax > y) {
    sealLowerOverlap(access, x, y, z, prevMax, backing);
    return;
  }
  roofPut(x, y, z, state, alias);
  placed.push([x, y, z]);
};

const hasAdjacentPriorRoofAt = (
  access: RoofVoxelAccess,
  x: number,
  y: number,
  z: number,
): boolean => CARDINAL_OFFSETS.some(([dx, dz]) => access.prevRoofMaxY(x + dx, z + dz) >= y);

const backCellBelow = (
  access: RoofVoxelAccess,
  backing: string,
  x: number,
  y: number,
  z: number,
  minY: number,
): void => {
  if (y < 1 || access.isInsideRoom(x, y - 1, z)) return;
  const below = access.readVoxel(x, y - 1, z);
  if (y - 1 < minY) {
    if (below === null && hasAdjacentPriorRoofAt(access, x, y - 1, z)) {
      access.forcePut(x, y - 1, z, backing, null);
    }
    return;
  }
  if (below === null || isStairOrSlab(below)) access.forcePut(x, y - 1, z, backing, null);
};

const isValleyJunctionCell = (
  access: RoofVoxelAccess,
  x: number,
  y: number,
  z: number,
): boolean => {
  const cur = access.readVoxel(x, y, z);
  if (!cur || !isBottomRoofBlock(cur) || !parseBlockState(cur).name.endsWith('_stairs')) {
    return false;
  }
  const f = readFacing(parseBlockState(cur).properties);
  for (const [dx, dz] of CARDINAL_OFFSETS) {
    const nb = access.readVoxel(x + dx, y, z + dz);
    if (!nb || !parseBlockState(nb).name.endsWith('_stairs')) continue;
    const np = parseBlockState(nb).properties;
    if (np.half !== 'top' && isOrthogonalFacing(f, readFacing(np))) return true;
  }
  return false;
};

const sealValleyCorners = (
  access: RoofVoxelAccess,
  backing: string,
  valleyMiters: readonly IntVec3[],
  placed: readonly IntVec3[],
  minY: number,
): void => {
  for (const [vx, vy, vz] of valleyMiters) backCellBelow(access, backing, vx, vy, vz, minY);
  for (const [px, py, pz] of placed) {
    if (access.prevRoofMaxY(px, pz) >= 0 && isValleyJunctionCell(access, px, py, pz)) {
      backCellBelow(access, backing, px, py, pz, minY);
    }
    for (const [dx, dz] of CARDINAL_OFFSETS) {
      const nx = px + dx;
      const nz = pz + dz;
      if (access.prevRoofMaxY(nx, nz) >= 0 && isValleyJunctionCell(access, nx, py, nz)) {
        backCellBelow(access, backing, nx, py, nz, minY);
      }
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
  const mainStairName = parseBlockState(resolve(op.stair, ownerPath, op.from).state).name;
  const valleyMiters: IntVec3[] = [];
  const placed: IntVec3[] = [];
  return {
    put: (x, y, z, state, alias) =>
      putValleyAware(
        access,
        roofPut,
        backing,
        mainStairName,
        valleyMiters,
        placed,
        x,
        y,
        z,
        state,
        alias,
      ),
    sealValleys: (minY) => sealValleyCorners(access, backing, valleyMiters, placed, minY),
    sealDormerCell: (x, y, z, minY) => {
      if (y - 1 < minY || access.isInsideRoom(x, y - 1, z)) return;
      const below = access.readVoxel(x, y - 1, z);
      if (below && isStairOrSlab(below)) access.forcePut(x, y - 1, z, backing, null);
    },
  };
};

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
  minY: number,
  put: VoxelSetter,
  resolve: StateResolver,
  owner: string,
  sealDormerCell: (x: number, y: number, z: number, minY: number) => void,
): void => {
  sealDormerCell(x, y, z, minY);
  const access = op.access;
  if (!access || (dy !== dHeight && !isEdge)) return;
  const key = dy === dHeight ? op.ridge : (op.gable ?? op.ridge);
  for (let step = 1; step <= 3; step += 1) {
    const ix = alongX ? x : x + sign * step;
    const iz = alongX ? z + sign * step : z;
    if (access.isInsideRoom(ix, y, iz) || access.readVoxel(ix, y, iz) !== null) break;
    const res = resolve(key, owner, [ix, y, iz]);
    put(ix, y, iz, res.state, res.assetAlias);
    sealDormerCell(ix, y, iz, minY);
  }
};

const toTopSlab = (state: string): string | null => {
  const parsed = parseBlockState(state);
  if (!parsed.name.endsWith('_slab')) return null;
  return formatBlockState({ name: parsed.name, properties: { ...parsed.properties, type: 'top' } });
};

const emitRakeColumnPair = (
  u: number,
  y: number,
  a: number,
  b: number,
  axis: 'x' | 'z',
  level: number,
  op: RoofOpInput,
  stairState: string,
  topRidge: string | null,
  soffitPut: VoxelSetter,
): boolean => {
  const place = (v: number, s: string) =>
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

/** Emits horizontal half=top under-eave soffit stairs along roof eaves. */
export const emitUnderEaves = (
  op: RoofOpInput,
  min: IntVec3,
  max: IntVec3,
  put: VoxelSetter,
  resolve: StateResolver,
  owner: string,
): void => {
  if (!op.underEave || min[1] < 1 || op.style === 'flat_parapet') return;
  if (op.style === 'cantilever' && op.overhang === 0) return;
  const ey = min[1] - 1;
  const key = op.trim ?? op.stair;
  if (op.style !== 'gable' || op.axis === 'z') {
    for (let z = min[2]; z <= max[2]; z += 1) {
      const s0 = resolve(key, owner, [min[0], ey, z]).state;
      put(min[0], ey, z, withStairFacing(s0, 'east', 'top'), null);
      const s1 = resolve(key, owner, [max[0], ey, z]).state;
      put(max[0], ey, z, withStairFacing(s1, 'west', 'top'), null);
    }
  }
  if (op.style !== 'gable' || op.axis === 'x') {
    for (let x = min[0]; x <= max[0]; x += 1) {
      const s0 = resolve(key, owner, [x, ey, min[2]]).state;
      put(x, ey, min[2], withStairFacing(s0, 'south', 'top'), null);
      const s1 = resolve(key, owner, [x, ey, max[2]]).state;
      put(x, ey, max[2], withStairFacing(s1, 'north', 'top'), null);
    }
  }
};

const rakeStepY = (pitch: RoofOpInput['pitch'], lvl: number): number =>
  pitch === 'shallow' ? Math.floor(lvl / 2) : pitch === 'steep' ? lvl * 2 : lvl;

const emitRakeSlice = (
  u: number,
  minY: number,
  maxY: number,
  minV: number,
  maxV: number,
  half: number,
  op: RoofOpInput,
  stairState: string,
  topRidge: string | null,
  soffitPut: VoxelSetter,
): void => {
  for (let level = 1; level < half; level += 1) {
    const y = minY + rakeStepY(op.pitch, level);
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
  abut: { readonly abutMin: boolean; readonly abutMax: boolean } = {
    abutMin: false,
    abutMax: false,
  },
): void => {
  if (!op.underEave || op.style !== 'gable' || op.overhang <= 0) return;
  const soffitPut: VoxelSetter = (x, y, z, s, a) => {
    if (!op.access || op.access.canPlace(x, y, z, 'soffit')) put(x, y, z, s, a);
  };
  const gableOffset = op.battlement ? Math.max(0, op.overhang - 1) : op.overhang;
  const alongX = op.axis === 'x';
  const [minU, maxU] = alongX ? [min[0], max[0]] : [min[2], max[2]];
  const [minV, maxV] = alongX ? [min[2], max[2]] : [min[0], max[0]];
  const leftGable = Math.min(maxU, minU + gableOffset);
  const rightGable = Math.max(minU, maxU - gableOffset);
  const stairState = resolve(op.trim ?? op.stair, ownerPath, min).state;
  const topRidge = toTopSlab(resolve(op.ridge, ownerPath, min).state);
  const half = Math.ceil((maxV - minV + 1) / 2);
  for (let u = minU; u <= maxU; u += 1) {
    const isLeftOverhang = u < leftGable && !abut.abutMin;
    const isRightOverhang = u > rightGable && !abut.abutMax;
    if (isLeftOverhang || isRightOverhang) {
      emitRakeSlice(u, min[1], max[1], minV, maxV, half, op, stairState, topRidge, soffitPut);
    }
  }
};

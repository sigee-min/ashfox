import type { CardinalFacing, IntVec3, RoofPitch } from '../../../project/structure/contract';
import { formatBlockState, parseBlockState } from '../../../project/structure/state';
import type { StructureRoomMeta } from '../contract';
import { pitchStepY } from '../roof/roofPitch';

export type VoxelPut = (
  x: number,
  y: number,
  z: number,
  state: string,
  assetAlias: string | null,
) => void;

export type StateResolve = (
  keyOrState: string,
  ownerPath: string,
  pos?: IntVec3,
) => { readonly state: string; readonly assetAlias: string | null };

const octagonChamfer = (w: number, d: number): number =>
  w <= 2 || d <= 2 ? 0 : Math.max(1, Math.floor(Math.min(w, d) / 4));

const cornerDist = (x: number, z: number, x0: number, x1: number, z0: number, z1: number): number =>
  Math.min(x - x0 + (z - z0), x1 - x + (z - z0), x - x0 + (z1 - z), x1 - x + (z1 - z));

type CellRole = 'outside' | 'perimeter' | 'interior';
type RoomFootprint = Pick<StructureRoomMeta, 'from' | 'to' | 'shape'>;

const rowInset = (from: IntVec3, to: IntVec3, shape: RoomFootprint['shape'], dz: number): number =>
  shape === 'octagon'
    ? Math.max(0, octagonChamfer(to[0] - from[0] + 1, to[2] - from[2] + 1) - dz)
    : 0;

/** Classifies the horizontal footprint shared by emitted shells and room audits. */
export const classifyFootprintCell = (
  x: number,
  z: number,
  from: IntVec3,
  to: IntVec3,
  shape: RoomFootprint['shape'],
): CellRole => {
  const dz = Math.min(z - from[2], to[2] - z);
  if (dz < 0) return 'outside';
  const dx = Math.min(x - from[0], to[0] - x);
  const inset = rowInset(from, to, shape, dz);
  if (dx < inset) return 'outside';
  return dx === inset || dz === 0 ? 'perimeter' : 'interior';
};

export const visitFootprintBoxes = (
  { from, to, shape }: RoomFootprint,
  visit: (from: IntVec3, to: IntVec3) => void,
): void => {
  if (shape !== 'octagon') {
    visit(from, to);
    return;
  }
  for (let z = from[2]; z <= to[2]; z++) {
    const inset = rowInset(from, to, shape, Math.min(z - from[2], to[2] - z));
    visit([from[0] + inset, from[1], z], [to[0] - inset, to[1], z]);
  }
};

export const visitRoomCorners = (
  { from, to, shape }: RoomFootprint,
  visit: (x: number, z: number) => void,
): void => {
  if (shape === 'octagon') {
    visitRoomPerimeter({ from, to, shape }, (x, z) => {
      if (isFootprintCorner(x, z, from, to, shape)) visit(x, z);
    });
    return;
  }
  for (const z of [from[2], to[2]]) for (const x of [from[0], to[0]]) visit(x, z);
};

/** Enumerates just the perimeter, using the same footprint row bounds as classification. */
export const visitRoomPerimeter = (
  { from, to, shape }: RoomFootprint,
  visit: (x: number, z: number) => void,
): void => {
  for (let z = from[2]; z <= to[2]; z += 1) {
    const dz = Math.min(z - from[2], to[2] - z);
    const inset = rowInset(from, to, shape, dz);
    const x0 = from[0] + inset;
    const x1 = to[0] - inset;
    if (x0 > x1) continue;
    if (dz === 0) {
      for (let x = x0; x <= x1; x += 1) visit(x, z);
    } else {
      visit(x0, z);
      if (x1 !== x0) visit(x1, z);
    }
  }
};

/** Floors and ceilings bound the room volume; only its open vertical span is interior. */
export const classifyRoomCell = (
  room: RoomFootprint,
  x: number,
  y: number,
  z: number,
): CellRole => {
  if (y < room.from[1] || y > room.to[1]) return 'outside';
  const role = classifyFootprintCell(x, z, room.from, room.to, room.shape);
  if (role === 'interior' && (y === room.from[1] || y === room.to[1])) return 'perimeter';
  return role;
};

/** Projects the strict room interior into inclusive boxes within the requested Z range. */
export const visitRoomInteriorBoxes = (
  { from, to, shape }: RoomFootprint,
  zRange: readonly [number, number],
  visit: (from: IntVec3, to: IntVec3) => void,
): void => {
  const y = from[1] + 1;
  const z0 = Math.max(from[2] + 1, zRange[0]);
  const z1 = Math.min(to[2] - 1, zRange[1]);
  if (z0 > z1) return;
  const visitRow = (z: number, endZ = z): void => {
    const dz = Math.min(z - from[2], to[2] - z);
    const inset = rowInset(from, to, shape, dz) + 1;
    const x = from[0] + inset;
    if (classifyRoomCell({ from, to, shape }, x, y, z) !== 'interior') return;
    visit([x, y, z], [to[0] - inset, to[1] - 1, endZ]);
  };
  if (shape !== 'octagon') {
    visitRow(z0, z1);
    return;
  }
  for (let z = z0; z <= z1; z += 1) visitRow(z);
};

/** Courtyards have a shell footprint, but are not weatherproof rooms. */
export const isEnclosedRoom = (room: StructureRoomMeta): boolean =>
  room.enclosed && room.kind !== 'courtyard';

export const isOctagonOutside = (x: number, z: number, from: IntVec3, to: IntVec3): boolean =>
  classifyFootprintCell(x, z, from, to, 'octagon') === 'outside';

export const isOctagonPerimeter = (x: number, z: number, from: IntVec3, to: IntVec3): boolean =>
  classifyFootprintCell(x, z, from, to, 'octagon') === 'perimeter';

export const isFootprintCorner = (
  x: number,
  z: number,
  from: IntVec3,
  to: IntVec3,
  shape: StructureRoomMeta['shape'],
): boolean => {
  const [x0, _y0, z0] = from;
  const [x1, _y1, z1] = to;
  const onXEdge = x === x0 || x === x1;
  const onZEdge = z === z0 || z === z1;
  if (shape !== 'octagon') return onXEdge && onZEdge;
  const c = octagonChamfer(x1 - x0 + 1, z1 - z0 + 1);
  if (cornerDist(x, z, x0, x1, z0, z1) !== c) return false;
  return c <= 2 || onXEdge || onZEdge;
};

export const octagonWallRange = (
  from: IntVec3,
  to: IntVec3,
  wall: CardinalFacing,
): readonly [number, number] => {
  const c = octagonChamfer(to[0] - from[0] + 1, to[2] - from[2] + 1);
  return wall === 'north' || wall === 'south' ? [from[0] + c, to[0] - c] : [from[2] + c, to[2] - c];
};

export const withStairFacing = (
  baseState: string,
  facing: CardinalFacing,
  half: 'bottom' | 'top' = 'bottom',
): string => {
  const parsed = parseBlockState(baseState);
  return formatBlockState({
    name: parsed.name,
    properties: { ...parsed.properties, half, facing },
  });
};

const emitHipRing = (
  y: number,
  x0: number,
  x1: number,
  z0: number,
  z1: number,
  stairKey: string,
  ridgeKey: string,
  resolve: StateResolve,
  owner: string,
  put: VoxelPut,
  cells: IntVec3[],
  half: 'bottom' | 'top' = 'bottom',
): void => {
  if (x0 === x1 || z0 === z1) {
    const ridge = resolve(ridgeKey, owner, [x0, y, z0]);
    for (let x = x0; x <= x1; x += 1) {
      for (let z = z0; z <= z1; z += 1) {
        put(x, y, z, ridge.state, ridge.assetAlias);
        cells.push([x, y, z]);
      }
    }
    return;
  }
  const { state: stair, assetAlias } = resolve(stairKey, owner, [x0, y, z0]);
  for (let x = x0; x <= x1; x += 1) {
    put(x, y, z0, withStairFacing(stair, 'south', half), assetAlias);
    cells.push([x, y, z0]);
    put(x, y, z1, withStairFacing(stair, 'north', half), assetAlias);
    cells.push([x, y, z1]);
  }
  for (let z = z0 + 1; z < z1; z += 1) {
    put(x0, y, z, withStairFacing(stair, 'east', half), assetAlias);
    cells.push([x0, y, z]);
    put(x1, y, z, withStairFacing(stair, 'west', half), assetAlias);
    cells.push([x1, y, z]);
  }
};

const emitHipLevel = (
  pitch: RoofPitch,
  stairKey: string,
  ridgeKey: string,
  y: number,
  maxY: number,
  x0: number,
  x1: number,
  z0: number,
  z1: number,
  level: number,
  put: VoxelPut,
  resolve: StateResolve,
  owner: string,
  cells: IntVec3[],
): void => {
  if (level > 0 && pitchStepY(pitch, level) > pitchStepY(pitch, level - 1))
    emitHipRing(y - 1, x0, x1, z0, z1, stairKey, ridgeKey, resolve, owner, put, cells, 'top');
  emitHipRing(y, x0, x1, z0, z1, stairKey, ridgeKey, resolve, owner, put, cells);
  if (pitch === 'steep' && y + 1 <= maxY) {
    emitHipRing(y + 1, x0, x1, z0, z1, stairKey, ridgeKey, resolve, owner, put, cells);
  }
};

export const emitHipPyramid = (
  pitch: RoofPitch,
  stairKey: string,
  ridgeKey: string,
  min: IntVec3,
  max: IntVec3,
  put: VoxelPut,
  resolve: StateResolve,
  owner: string,
  cells: IntVec3[],
): void => {
  const half = Math.min(Math.ceil((max[0] - min[0] + 1) / 2), Math.ceil((max[2] - min[2] + 1) / 2));
  for (let level = 0; level < half; level += 1) {
    const y = min[1] + pitchStepY(pitch, level);
    const x0 = min[0] + level;
    const x1 = max[0] - level;
    const z0 = min[2] + level;
    const z1 = max[2] - level;
    if (y > max[1] || x0 > x1 || z0 > z1) break;
    emitHipLevel(
      pitch,
      stairKey,
      ridgeKey,
      y,
      max[1],
      x0,
      x1,
      z0,
      z1,
      level,
      put,
      resolve,
      owner,
      cells,
    );
  }
};

const emitBattlementCell = (
  x: number,
  y: number,
  z: number,
  min: IntVec3,
  max: IntVec3,
  octagonal: boolean,
  blockKey: string,
  resolve: StateResolve,
  owner: string,
  put: VoxelPut,
  cells: IntVec3[],
): void => {
  const shape = octagonal ? 'octagon' : 'rect';
  const role = classifyFootprintCell(x, z, min, max, shape);
  if (role === 'outside') return;
  const base = resolve(blockKey, owner, [x, y, z]);
  put(x, y, z, base.state, base.assetAlias);
  cells.push([x, y, z]);
  if (role !== 'perimeter' || y + 1 > max[1]) return;
  const corner = isFootprintCorner(x, z, min, max, shape);
  if (corner || (x + z) % 2 === 0) {
    const merlon = resolve(blockKey, owner, [x, y + 1, z]);
    put(x, y + 1, z, merlon.state, merlon.assetAlias);
    cells.push([x, y + 1, z]);
  }
};

export const emitBattlementRing = (
  min: IntVec3,
  max: IntVec3,
  octagonal: boolean,
  blockKey: string,
  resolve: StateResolve,
  owner: string,
  put: VoxelPut,
  cells: IntVec3[],
): void => {
  for (let z = min[2]; z <= max[2]; z += 1) {
    for (let x = min[0]; x <= max[0]; x += 1) {
      emitBattlementCell(x, min[1], z, min, max, octagonal, blockKey, resolve, owner, put, cells);
    }
  }
};

const spireInwardFacing = (
  x: number,
  z: number,
  x0: number,
  x1: number,
  z0: number,
  z1: number,
): CardinalFacing | null => {
  if (z === z0) return 'south';
  if (z === z1) return 'north';
  if (x === x0) return 'east';
  if (x === x1) return 'west';
  return null;
};

type SpireCellVisitor = (x: number, z: number, outer: boolean) => void;

// Clip support to the strict interior so the outer edges retain precedence and row order.
const emitSpireSupport = (
  innerMin: IntVec3,
  innerMax: IntVec3,
  emit: SpireCellVisitor,
  z: number,
  dz: number,
  left: number,
  right: number,
): void => {
  const inset = rowInset(innerMin, innerMax, 'octagon', dz - 1);
  const start = innerMin[0] + inset;
  const end = innerMax[0] - inset;
  if (dz === 1) {
    const last = Math.min(right - 1, end);
    for (let x = Math.max(left + 1, start); x <= last; x += 1) emit(x, z, false);
    return;
  }
  if (start > left) emit(start, z, false);
  if (end < right && end > start) emit(end, z, false);
};

const emitSpireTierLayer = (
  y: number,
  boxMin: IntVec3,
  boxMax: IntVec3,
  isTop: boolean,
  stairKey: string,
  solidKey: string,
  resolve: StateResolve,
  owner: string,
  put: VoxelPut,
  cells: IntVec3[],
): void => {
  const innerMin: IntVec3 = [boxMin[0] + 1, y, boxMin[2] + 1];
  const innerMax: IntVec3 = [boxMax[0] - 1, y, boxMax[2] - 1];
  const emit: SpireCellVisitor = (x, z, outer) => {
    const facing =
      isTop && outer ? spireInwardFacing(x, z, boxMin[0], boxMax[0], boxMin[2], boxMax[2]) : null;
    if (facing) {
      const { state: stair, assetAlias } = resolve(stairKey, owner, [x, y, z]);
      put(x, y, z, withStairFacing(stair, facing), assetAlias);
    } else {
      const res = resolve(solidKey, owner, [x, y, z]);
      put(x, y, z, res.state, res.assetAlias);
    }
    cells.push([x, y, z]);
  };

  visitSpireTierRows(boxMin, boxMax, innerMin, innerMax, isTop, emit);
};

const visitSpireTierRows = (
  boxMin: IntVec3,
  boxMax: IntVec3,
  innerMin: IntVec3,
  innerMax: IntVec3,
  isTop: boolean,
  emit: SpireCellVisitor,
): void => {
  for (let z = boxMin[2]; z <= boxMax[2]; z += 1) {
    const dz = Math.min(z - boxMin[2], boxMax[2] - z);
    const inset = rowInset(boxMin, boxMax, 'octagon', dz);
    const left = boxMin[0] + inset;
    const right = boxMax[0] - inset;
    if (dz === 0) {
      for (let x = left; x <= right; x += 1) emit(x, z, true);
      continue;
    }
    emit(left, z, true);
    if (right - left > 1 && isTop) emitSpireSupport(innerMin, innerMax, emit, z, dz, left, right);
    if (right > left) emit(right, z, true);
  }
};

const emitSpireFinial = (
  cx: number,
  cz: number,
  startY: number,
  maxY: number,
  ridgeKey: string,
  resolve: StateResolve,
  owner: string,
  put: VoxelPut,
  cells: IntVec3[],
): void => {
  if (startY > maxY) return;
  const cap = resolve(ridgeKey, owner, [cx, startY, cz]);
  put(cx, startY, cz, cap.state, cap.assetAlias);
  cells.push([cx, startY, cz]);
  if (startY + 2 <= maxY) {
    put(cx, startY + 1, cz, 'minecraft:dark_oak_fence', null);
    put(cx, startY + 2, cz, 'minecraft:lantern[hanging=false]', null);
    cells.push([cx, startY + 1, cz], [cx, startY + 2, cz]);
  } else if (startY + 1 <= maxY) {
    put(cx, startY + 1, cz, 'minecraft:lantern[hanging=false]', null);
    cells.push([cx, startY + 1, cz]);
  }
};

interface SpireSpec {
  readonly pitch: 'shallow' | 'standard' | 'steep';
  readonly stair: string;
  readonly ridge: string;
  readonly trim?: string;
  readonly gable?: string;
  readonly battlement?: boolean;
}

const emitSpireTier = (
  op: SpireSpec,
  curY: number,
  tierH: number,
  maxY: number,
  x0: number,
  x1: number,
  z0: number,
  z1: number,
  solidKey: string,
  put: VoxelPut,
  resolve: StateResolve,
  owner: string,
  cells: IntVec3[],
): void => {
  const boxMin: IntVec3 = [x0, curY, z0];
  const boxMax: IntVec3 = [x1, curY, z1];
  for (let dy = 0; dy < tierH && curY + dy <= maxY; dy += 1) {
    emitSpireTierLayer(
      curY + dy,
      boxMin,
      boxMax,
      dy === tierH - 1,
      op.stair,
      solidKey,
      resolve,
      owner,
      put,
      cells,
    );
  }
};

export const emitSpireRoof = (
  op: SpireSpec,
  min: IntVec3,
  max: IntVec3,
  put: VoxelPut,
  resolve: StateResolve,
  owner: string,
  cells: IntVec3[],
): void => {
  const solidKey = op.gable ?? op.trim ?? op.ridge;
  const inset = op.battlement ? 1 : 0;
  if (op.battlement) emitBattlementRing(min, max, true, solidKey, resolve, owner, put, cells);
  let [x0, curY, z0] = [min[0] + inset, min[1] + inset, min[2] + inset];
  let [x1, z1] = [max[0] - inset, max[2] - inset];
  for (let level = 0; x0 <= x1 && z0 <= z1 && curY <= max[1]; level += 1) {
    if (x0 === x1 && z0 === z1) {
      emitSpireFinial(x0, z0, curY, max[1], op.ridge, resolve, owner, put, cells);
      break;
    }
    const tierH = op.pitch === 'shallow' ? 1 : op.pitch === 'steep' || level < 2 ? 2 : 1;
    emitSpireTier(op, curY, tierH, max[1], x0, x1, z0, z1, solidKey, put, resolve, owner, cells);
    curY += tierH;
    x0 += 1;
    x1 -= 1;
    z0 += 1;
    z1 -= 1;
  }
};

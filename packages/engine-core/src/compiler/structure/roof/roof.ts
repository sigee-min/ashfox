import { failEval } from '../weather/weathering';
import type {
  CardinalFacing,
  IntVec3,
  RoofChimneySpec,
  RoofDormerSpec,
} from '../../../project/structure/contract';
import type { StructureRoomMeta } from '../contract';
import { emitBattlementRing, emitHipPyramid, emitSpireRoof, withStairFacing } from '../ops/octagon';
import { emitArmoredBulkheadRoof, emitCantileverRoof, emitFlatParapetRoof } from './roofDeck';
import { pitchStepY } from './roofPitch';
import type {
  AbuttingGableEnds,
  RoofEmitResult,
  RoofOpInput,
  StateResolver,
  VoxelCarver,
  VoxelSetter,
} from './roofTypes';
import { createValleyRoofSetter, emitGableRakeSoffits, emitUnderEaves } from './roofValley';
import { detectAbuttingGableEnds, extendAbuttingGables, extendDormerInward } from './roofAbut';

const fillGableSpan = (
  axis: 'x' | 'z',
  fixed: number,
  y: number,
  a: number,
  b: number,
  key: string | undefined,
  resolve: StateResolver,
  owner: string,
  put: VoxelSetter,
): void => {
  if (!key) return;
  for (let i = a + 1; i <= b - 1; i += 1) {
    const x = axis === 'z' ? i : fixed;
    const z = axis === 'z' ? fixed : i;
    const r = resolve(key, owner, [x, y, z]);
    put(x, y, z, r.state, r.assetAlias);
  }
};

const gablePlaneBounds = (
  op: RoofOpInput,
  minU: number,
  maxU: number,
): readonly [number, number] => {
  const off = op.battlement ? Math.max(0, op.overhang - 1) : op.overhang;
  return [Math.min(maxU, minU + off), Math.max(minU, maxU - off)];
};

const emitGablePair = (
  op: RoofOpInput,
  v: number,
  y: number,
  low: number,
  high: number,
  key: string,
  slab: boolean,
  put: VoxelSetter,
  resolve: StateResolver,
  owner: string,
  cells: IntVec3[],
) => {
  const alongX = op.axis === 'x';
  const left: IntVec3 = alongX ? [v, y, low] : [low, y, v];
  if (low === high) {
    const ridge = resolve(op.ridge, owner, left);
    put(...left, ridge.state, ridge.assetAlias);
    cells.push(left);
    return;
  }
  const right: IntVec3 = alongX ? [v, y, high] : [high, y, v];
  const material = slab ? op.ridge : key;
  const a = resolve(material, owner, left).state;
  const b = resolve(material, owner, right).state;
  put(...left, slab ? a : withStairFacing(a, alongX ? 'south' : 'east'), null);
  put(...right, slab ? b : withStairFacing(b, alongX ? 'north' : 'west'), null);
  cells.push(left, right);
};

const gableMaterial = (
  op: RoofOpInput,
  abut: AbuttingGableEnds,
  fixed: number,
  min: number,
  max: number,
) => {
  const end = (fixed === min && !abut.abutMin) || (fixed === max && !abut.abutMax);
  return end ? (op.trim ?? op.stair) : op.stair;
};

const emitGableRow = (
  op: RoofOpInput,
  min: IntVec3,
  max: IntVec3,
  abut: AbuttingGableEnds,
  put: VoxelSetter,
  gablePut: VoxelSetter,
  resolve: StateResolver,
  owner: string,
  cells: IntVec3[],
  level: number,
  y: number,
): void => {
  const [u, v] = op.axis === 'x' ? ([2, 0] as const) : ([0, 2] as const);
  const low = min[u] + level,
    high = max[u] - level;
  const slab = op.pitch === 'shallow' && level % 2 === 1;
  const extra = op.pitch === 'steep' && y < max[1] && low < high;
  const [front, back] = gablePlaneBounds(op, min[v], max[v]);
  for (let fixed = min[v]; fixed <= max[v]; fixed++) {
    const key = gableMaterial(op, abut, fixed, min[v], max[v]);
    emitGablePair(op, fixed, y, low, high, key, slab, put, resolve, owner, cells);
    if (extra) emitGablePair(op, fixed, y + 1, low, high, key, false, put, resolve, owner, cells);
    if (fixed !== front && fixed !== back) continue;
    fillGableSpan(op.axis, fixed, y, low, high, op.gable, resolve, owner, gablePut);
    if (extra) fillGableSpan(op.axis, fixed, y + 1, low, high, op.gable, resolve, owner, gablePut);
  }
};
const emitGable = (
  op: RoofOpInput,
  min: IntVec3,
  max: IntVec3,
  abut: AbuttingGableEnds,
  put: VoxelSetter,
  gablePut: VoxelSetter,
  resolve: StateResolver,
  owner: string,
  cells: IntVec3[],
): void => {
  const u = op.axis === 'x' ? 2 : 0;
  for (let level = 0; min[u] + level <= max[u] - level; level++) {
    const y = min[1] + pitchStepY(op.pitch, level);
    if (y > max[1]) break;
    emitGableRow(op, min, max, abut, put, gablePut, resolve, owner, cells, level, y);
  }
};

const emitDormerCell = (
  d: RoofDormerSpec,
  op: RoofOpInput,
  x: number,
  y: number,
  z: number,
  dy: number,
  isEdge: boolean,
  alongX: boolean,
  sign: number,
  min: IntVec3,
  max: IntVec3,
  put: VoxelSetter,
  carve: VoxelCarver,
  resolve: StateResolver,
  owner: string,
  sealDormerCell: (x: number, y: number, z: number, minY: number) => void,
): void => {
  const key = dy === d.height ? op.ridge : isEdge && d.width >= 3 ? (op.gable ?? op.ridge) : null;
  if (key !== null) {
    const res = resolve(key, owner, [x, y, z]);
    put(x, y, z, res.state, res.assetAlias);
    extendDormerInward(
      op,
      x,
      y,
      z,
      dy,
      d.height,
      isEdge,
      alongX,
      sign,
      min,
      max,
      put,
      resolve,
      owner,
      sealDormerCell,
    );
    return;
  }
  if (d.windowBlock) {
    const win = resolve(d.windowBlock, owner, [x, y, z]);
    put(x, y, z, win.state, win.assetAlias);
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
  const sign = wall === 'north' || wall === 'west' ? 1 : -1;
  return base + sign * (overhang + 1);
};

const emitDormer = (
  d: RoofDormerSpec,
  op: RoofOpInput,
  min: IntVec3,
  max: IntVec3,
  put: VoxelSetter,
  carve: VoxelCarver,
  resolve: StateResolver,
  owner: string,
  sealDormerCell: (x: number, y: number, z: number, minY: number) => void,
): void => {
  const alongX = d.wall === 'north' || d.wall === 'south';
  const centerU = Math.floor((alongX ? min[0] + max[0] : min[2] + max[2]) / 2) + d.offset;
  const startU = centerU - Math.floor(d.width / 2);
  const endU = startU + d.width;
  const sign = d.wall === 'north' || d.wall === 'west' ? 1 : -1;
  const depth = dormerDepth(d.wall, min, max, op.overhang);
  for (let u = startU; u < endU; u += 1) {
    const isEdge = u === startU || u === endU - 1;
    for (let dy = 1; dy <= d.height; dy += 1) {
      const x = alongX ? u : depth;
      const z = alongX ? depth : u;
      emitDormerCell(
        d,
        op,
        x,
        min[1] + dy,
        z,
        dy,
        isEdge,
        alongX,
        sign,
        min,
        max,
        put,
        carve,
        resolve,
        owner,
        sealDormerCell,
      );
    }
  }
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
  const firstX = room ? room.from[0] + 1 : min[0] + 1;
  const lastX = (room ? room.to[0] : max[0]) - c.width;
  const firstZ = room ? room.from[2] + 1 : min[2] + 1;
  const lastZ = (room ? room.to[2] : max[2]) - c.width;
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

const emitChimney = (
  c: RoofChimneySpec,
  [cx, cz, baseY]: IntVec3,
  peakY: number,
  put: VoxelSetter,
  resolve: StateResolver,
  owner: string,
): IntVec3 => {
  const topY = peakY + c.rise;
  for (let y = baseY; y <= topY; y += 1) {
    for (let dx = 0; dx < c.width; dx += 1) {
      for (let dz = 0; dz < c.width; dz += 1) {
        const r = resolve(c.block, owner, [cx + dx, y, cz + dz]);
        put(cx + dx, y, cz + dz, r.state, r.assetAlias);
      }
    }
  }
  if (c.cap) put(cx, topY + 1, cz, 'minecraft:stone_brick_slab[type=bottom]', null);
  return [cx, topY, cz];
};

const maxCellY = (cells: readonly IntVec3[], fallback: number): number => {
  if (cells.length === 0) return fallback;
  let peak = cells[0]![1];
  for (let i = 1; i < cells.length; i += 1) {
    if (cells[i]![1] > peak) peak = cells[i]![1];
  }
  return peak;
};

const DECK_EMITTERS = {
  flat_parapet: emitFlatParapetRoof,
  cantilever: emitCantileverRoof,
  armored_bulkhead: emitArmoredBulkheadRoof,
} as const;

const emitDeckStyle = (
  op: RoofOpInput,
  style: 'flat_parapet' | 'cantilever' | 'armored_bulkhead',
  min: IntVec3,
  max: IntVec3,
  roofPut: VoxelSetter,
  resolve: StateResolver,
  ownerPath: string,
  roofCells: IntVec3[],
): void => DECK_EMITTERS[style]({ ...op, style }, min, max, roofPut, resolve, ownerPath, roofCells);

const emitSlopedBody = (
  op: RoofOpInput,
  min: IntVec3,
  max: IntVec3,
  abut: AbuttingGableEnds,
  roofPut: VoxelSetter,
  gablePut: VoxelSetter,
  resolve: StateResolver,
  ownerPath: string,
  roofCells: IntVec3[],
): void => {
  if (op.style === 'flat_parapet' || op.style === 'cantilever' || op.style === 'armored_bulkhead') {
    emitDeckStyle(op, op.style, min, max, roofPut, resolve, ownerPath, roofCells);
    return;
  }
  if (op.style === 'spire') {
    emitSpireRoof(op, min, max, roofPut, resolve, ownerPath, roofCells);
    return;
  }
  let sMin = min;
  let sMax = max;
  if (op.battlement && max[0] - min[0] >= 4 && max[2] - min[2] >= 4) {
    emitBattlementRing(
      min,
      max,
      false,
      op.gable ?? op.trim ?? op.ridge,
      resolve,
      ownerPath,
      roofPut,
      roofCells,
    );
    sMin = [min[0] + 1, min[1] + 1, min[2] + 1];
    sMax = [max[0] - 1, max[1], max[2] - 1];
  }
  if (op.style === 'gable') {
    emitGable(op, sMin, sMax, abut, roofPut, gablePut, resolve, ownerPath, roofCells);
    extendAbuttingGables(op, sMin, sMax, abut, roofPut, resolve, ownerPath, roofCells);
  } else
    emitHipPyramid(
      op.pitch,
      op.stair,
      op.ridge,
      sMin,
      sMax,
      roofPut,
      resolve,
      ownerPath,
      roofCells,
    );
};

const roofWriters = (op: RoofOpInput, put: VoxelSetter) => {
  const writer =
    (kind: 'roof' | 'gable' | 'soffit'): VoxelSetter =>
    (x, y, z, state, alias) => {
      if (kind === 'soffit' && (op.access ? !op.access.inBounds(x, y, z) : y < 0)) return;
      if (!op.access || op.access.canPlace(x, y, z, kind)) put(x, y, z, state, alias);
    };
  return { roofPut: writer('roof'), gablePut: writer('gable'), soffitPut: writer('soffit') };
};
export const emitRoof = (
  op: RoofOpInput,
  rooms: ReadonlyMap<string, StructureRoomMeta>,
  put: VoxelSetter,
  carve: VoxelCarver,
  resolve: StateResolver,
  ownerPath: string,
): RoofEmitResult => {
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
  // A frame only permutes and reflects XZ, so opposite corners bound the entire footprint.
  if (op.access && (!op.access.inBounds(...min) || !op.access.inBounds(max[0], min[1], max[2]))) {
    failEval(
      ownerPath,
      'structure.out-of-bounds',
      `Roof footprint (${min}) to (${max}) outside grid`,
    );
  }
  resolve(op.stair, ownerPath, op.from);
  resolve(op.ridge, ownerPath, op.from);
  if (op.trim) resolve(op.trim, ownerPath, op.from);
  if (op.gable) resolve(op.gable, ownerPath, op.from);
  const chimneys = op.chimneys?.map((c) => ({
    c,
    bounds: chimneyBounds(c, min, max, rooms, ownerPath),
  }));
  const roofCells: IntVec3[] = [];
  const { roofPut, gablePut, soffitPut } = roofWriters(op, put);
  const abut = detectAbuttingGableEnds(op, min, max);
  const valley = createValleyRoofSetter(op, roofPut, resolve, ownerPath);
  emitSlopedBody(op, min, max, abut, valley.put, gablePut, resolve, ownerPath, roofCells);
  valley.sealValleys(min[1]);
  emitUnderEaves(op, min, max, soffitPut, resolve, ownerPath);
  emitGableRakeSoffits(op, min, max, soffitPut, resolve, ownerPath, abut);
  for (const d of op.dormers ?? [])
    emitDormer(d, op, min, max, put, carve, resolve, ownerPath, valley.sealDormerCell);
  const peakY = maxCellY(roofCells, min[1]);
  const chimneyTops =
    chimneys?.map(({ c, bounds }) => emitChimney(c, bounds, peakY, put, resolve, ownerPath)) ?? [];
  return {
    min,
    max,
    hasTrim: Boolean(op.trim),
    dormerCount: op.dormers?.length ?? 0,
    chimneyCount: chimneyTops.length,
    chimneyTops,
    roofCells,
  };
};

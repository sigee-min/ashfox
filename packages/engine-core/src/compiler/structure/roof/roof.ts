import type {
  CardinalFacing,
  IntVec3,
  RoofChimneySpec,
  RoofDormerSpec,
  RoofPitch,
} from '../../../project/structure/contract';
import type { StructureRoomMeta } from '../contract';
import { emitBattlementRing, emitHipPyramid, emitSpireRoof, withStairFacing } from '../ops/octagon';
import { emitArmoredBulkheadRoof, emitCantileverRoof, emitFlatParapetRoof } from './roofDeck';
import type {
  RoofEmitResult,
  RoofOpInput,
  StateResolver,
  VoxelCarver,
  VoxelSetter,
} from './roofTypes';
import { createValleyRoofSetter, emitGableRakeSoffits, emitUnderEaves } from './roofValley';
import {
  detectAbuttingGableEnds,
  extendAbuttingGables,
  extendDormerInward,
  type AbuttingGableEnds,
} from './roofAbut';

export type {
  RoofEmitResult,
  RoofOpInput,
  StateResolver,
  VoxelCarver,
  VoxelSetter,
} from './roofTypes';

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

const pitchStepY = (pitch: RoofPitch, level: number): number =>
  pitch === 'shallow' ? Math.floor(level / 2) : pitch === 'steep' ? level * 2 : level;

const emitGableZCell = (
  op: RoofOpInput,
  lx: number,
  rx: number,
  y: number,
  z: number,
  level: number,
  bounds: {
    readonly minZ: number;
    readonly maxZ: number;
    readonly maxY: number;
    readonly abutMin: boolean;
    readonly abutMax: boolean;
  },
  put: VoxelSetter,
  resolve: StateResolver,
  owner: string,
  cells: IntVec3[],
): void => {
  const isEnd = (z === bounds.minZ && !bounds.abutMin) || (z === bounds.maxZ && !bounds.abutMax);
  const k = op.trim && isEnd ? op.trim : op.stair;
  if (lx === rx) {
    const r = resolve(op.ridge, owner, [lx, y, z]);
    put(lx, y, z, r.state, r.assetAlias);
    cells.push([lx, y, z]);
    return;
  }
  const useSlab = op.pitch === 'shallow' && level % 2 === 1;
  const lRes = resolve(useSlab ? op.ridge : k, owner, [lx, y, z]);
  const rRes = resolve(useSlab ? op.ridge : k, owner, [rx, y, z]);
  put(lx, y, z, useSlab ? lRes.state : withStairFacing(lRes.state, 'east'), null);
  put(rx, y, z, useSlab ? rRes.state : withStairFacing(rRes.state, 'west'), null);
  cells.push([lx, y, z], [rx, y, z]);
  if (op.pitch === 'steep' && y + 1 <= bounds.maxY) {
    put(lx, y + 1, z, withStairFacing(resolve(k, owner, [lx, y + 1, z]).state, 'east'), null);
    put(rx, y + 1, z, withStairFacing(resolve(k, owner, [rx, y + 1, z]).state, 'west'), null);
    cells.push([lx, y + 1, z], [rx, y + 1, z]);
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

const emitGableZ = (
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
  const half = Math.ceil((max[0] - min[0] + 1) / 2);
  const bounds = { minZ: min[2], maxZ: max[2], maxY: max[1], ...abut };
  const [gMinZ, gMaxZ] = gablePlaneBounds(op, min[2], max[2]);
  for (let level = 0; level < half; level += 1) {
    const lx = min[0] + level;
    const rx = max[0] - level;
    const y = min[1] + pitchStepY(op.pitch, level);
    if (y > max[1]) break;
    for (let z = min[2]; z <= max[2]; z += 1) {
      emitGableZCell(op, lx, rx, y, z, level, bounds, put, resolve, owner, cells);
      if (z === gMinZ || z === gMaxZ) {
        fillGableSpan('z', z, y, lx, rx, op.gable, resolve, owner, gablePut);
        if (op.pitch === 'steep' && y + 1 <= max[1] && lx < rx)
          fillGableSpan('z', z, y + 1, lx, rx, op.gable, resolve, owner, gablePut);
      }
    }
  }
};

const emitGableXCell = (
  op: RoofOpInput,
  x: number,
  y: number,
  nz: number,
  sz: number,
  level: number,
  bounds: {
    readonly minX: number;
    readonly maxX: number;
    readonly maxY: number;
    readonly abutMin: boolean;
    readonly abutMax: boolean;
  },
  put: VoxelSetter,
  resolve: StateResolver,
  owner: string,
  cells: IntVec3[],
): void => {
  const isEnd = (x === bounds.minX && !bounds.abutMin) || (x === bounds.maxX && !bounds.abutMax);
  const k = op.trim && isEnd ? op.trim : op.stair;
  if (nz === sz) {
    const r = resolve(op.ridge, owner, [x, y, nz]);
    put(x, y, nz, r.state, r.assetAlias);
    cells.push([x, y, nz]);
    return;
  }
  const useSlab = op.pitch === 'shallow' && level % 2 === 1;
  const nRes = resolve(useSlab ? op.ridge : k, owner, [x, y, nz]);
  const sRes = resolve(useSlab ? op.ridge : k, owner, [x, y, sz]);
  put(x, y, nz, useSlab ? nRes.state : withStairFacing(nRes.state, 'south'), null);
  put(x, y, sz, useSlab ? sRes.state : withStairFacing(sRes.state, 'north'), null);
  cells.push([x, y, nz], [x, y, sz]);
  if (op.pitch === 'steep' && y + 1 <= bounds.maxY) {
    put(x, y + 1, nz, withStairFacing(resolve(k, owner, [x, y + 1, nz]).state, 'south'), null);
    put(x, y + 1, sz, withStairFacing(resolve(k, owner, [x, y + 1, sz]).state, 'north'), null);
    cells.push([x, y + 1, nz], [x, y + 1, sz]);
  }
};

const emitGableX = (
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
  const half = Math.ceil((max[2] - min[2] + 1) / 2);
  const bounds = { minX: min[0], maxX: max[0], maxY: max[1], ...abut };
  const [gMinX, gMaxX] = gablePlaneBounds(op, min[0], max[0]);
  for (let level = 0; level < half; level += 1) {
    const nz = min[2] + level;
    const sz = max[2] - level;
    const y = min[1] + pitchStepY(op.pitch, level);
    if (y > max[1]) break;
    for (let x = min[0]; x <= max[0]; x += 1) {
      emitGableXCell(op, x, y, nz, sz, level, bounds, put, resolve, owner, cells);
      if (x === gMinX || x === gMaxX) {
        fillGableSpan('x', x, y, nz, sz, op.gable, resolve, owner, gablePut);
        if (op.pitch === 'steep' && y + 1 <= max[1] && nz < sz)
          fillGableSpan('x', x, y + 1, nz, sz, op.gable, resolve, owner, gablePut);
      }
    }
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
  const halfW = Math.floor(d.width / 2);
  const sign = d.wall === 'north' || d.wall === 'west' ? 1 : -1;
  const depth = dormerDepth(d.wall, min, max, op.overhang);
  for (let u = centerU - halfW; u <= centerU + halfW; u += 1) {
    const isEdge = u === centerU - halfW || u === centerU + halfW;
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
): readonly [number, number, number] => {
  const room = c.room ? rooms.get(c.room) : undefined;
  const bx0 = room ? room.from[0] + 1 : min[0] + 1;
  const bx1 = room ? room.to[0] - 1 : max[0] - 1;
  const bz0 = room ? room.from[2] + 1 : min[2] + 1;
  const bz1 = room ? room.to[2] - 1 : max[2] - 1;
  const cx =
    (c.corner === 'nw' || c.corner === 'sw'
      ? bx0
      : c.corner === 'center'
        ? Math.floor((bx0 + bx1) / 2)
        : bx1 - c.width + 1) + c.offset[0];
  const cz =
    (c.corner === 'nw' || c.corner === 'ne'
      ? bz0
      : c.corner === 'center'
        ? Math.floor((bz0 + bz1) / 2)
        : bz1 - c.width + 1) + c.offset[1];
  return [cx, cz, room ? room.from[1] + 1 : min[1]];
};

const emitChimney = (
  c: RoofChimneySpec,
  min: IntVec3,
  max: IntVec3,
  peakY: number,
  rooms: ReadonlyMap<string, StructureRoomMeta>,
  put: VoxelSetter,
  resolve: StateResolver,
  owner: string,
): IntVec3 => {
  const [cx, cz, baseY] = chimneyBounds(c, min, max, rooms);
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
    const abut = detectAbuttingGableEnds(op, min, max);
    if (op.axis === 'z')
      emitGableZ(op, sMin, sMax, abut, roofPut, gablePut, resolve, ownerPath, roofCells);
    else emitGableX(op, sMin, sMax, abut, roofPut, gablePut, resolve, ownerPath, roofCells);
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

export const emitRoof = (
  op: RoofOpInput,
  rooms: ReadonlyMap<string, StructureRoomMeta>,
  put: VoxelSetter,
  carve: VoxelCarver,
  resolve: StateResolver,
  ownerPath: string,
): RoofEmitResult => {
  resolve(op.stair, ownerPath, op.from);
  resolve(op.ridge, ownerPath, op.from);
  if (op.trim) resolve(op.trim, ownerPath, op.from);
  if (op.gable) resolve(op.gable, ownerPath, op.from);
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
  const roofCells: IntVec3[] = [];
  const roofPut: VoxelSetter = (x, y, z, s, a) => {
    if (!op.canPlace || op.canPlace(x, y, z, 'roof')) put(x, y, z, s, a);
  };
  const gablePut: VoxelSetter = (x, y, z, s, a) => {
    if (!op.canPlace || op.canPlace(x, y, z, 'gable')) put(x, y, z, s, a);
  };
  const abut = detectAbuttingGableEnds(op, min, max);
  const valley = createValleyRoofSetter(op, roofPut, resolve, ownerPath);
  emitSlopedBody(op, min, max, valley.put, gablePut, resolve, ownerPath, roofCells);
  valley.sealValleys(min[1]);
  emitUnderEaves(op, min, max, roofPut, resolve, ownerPath);
  emitGableRakeSoffits(op, min, max, put, resolve, ownerPath, abut);
  for (const d of op.dormers ?? [])
    emitDormer(d, op, min, max, put, carve, resolve, ownerPath, valley.sealDormerCell);
  const peakY = maxCellY(roofCells, min[1]);
  const chimneyTops = (op.chimneys ?? []).map((c) =>
    emitChimney(c, min, max, peakY, rooms, put, resolve, ownerPath),
  );
  return {
    min,
    max,
    hasTrim: Boolean(op.trim),
    dormerCount: op.dormers?.length ?? 0,
    chimneyCount: op.chimneys?.length ?? 0,
    chimneyTops,
    roofCells,
  };
};

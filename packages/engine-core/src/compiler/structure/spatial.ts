import type { CompiledAnchor, HooksDocument } from '../../hooks/contract';
import {
  facingToNormal,
  facingToYawDegrees,
  propagateHooksTransforms,
} from '../../hooks/transform';
import type { Vec3 } from '../../model/identity';
import { resolveMaterialPolicy, type MaterialPolicy } from '../../model/materialPolicy';
import { CUBE_FACE_DIRECTIONS, CUBE_FACE_FRAMES } from '../../model/scene';
import type { TextureAsset } from '../../model/texture';
import {
  StructureInputError,
  type BlockRotation,
  type CardinalFacing,
  type IntVec3,
} from '../../project/structure/contract';
import { CLOCKWISE_FACING, readFacing, rotateCardinal } from '../../project/structure/facings';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type GableCellKey,
  type StructureBakedBatch,
  type StructureGrid,
  type StructureOpeningMeta,
  type StructureRoomMeta,
  type StructureSocketMeta,
} from './contract';
export const voxelBoundsError = ([w, h, d]: IntVec3, [x, y, z]: IntVec3) =>
  x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d
    ? `(${x}, ${y}, ${z}) outside (${w}, ${h}, ${d})`
    : undefined;

const VOXEL_XZ_BIAS = 131_072;
const VOXEL_Y_BIAS = 65_536;
const VOXEL_Y_SPAN = 131_072;
const VOXEL_XZ_SPAN = 262_144;
const CELL_XZ_BIAS = 33_554_432;
const CELL_XZ_SPAN = 67_108_864;

const assertCoord = (value: number, bias: number, axis: string): void => {
  if (!Number.isInteger(value) || value < -bias || value >= bias) {
    throw new RangeError(
      `Voxel coordinate ${axis}=${value} outside packed integer range [${-bias}, ${bias - 1}].`,
    );
  }
};

export const packVoxelKey = (x: number, y: number, z: number): number => {
  assertCoord(x, VOXEL_XZ_BIAS, 'x');
  assertCoord(y, VOXEL_Y_BIAS, 'y');
  assertCoord(z, VOXEL_XZ_BIAS, 'z');
  return (
    ((x + VOXEL_XZ_BIAS) * VOXEL_Y_SPAN + (y + VOXEL_Y_BIAS)) * VOXEL_XZ_SPAN + (z + VOXEL_XZ_BIAS)
  );
};

export const packCellKey = (x: number, z: number): number => {
  assertCoord(x, CELL_XZ_BIAS, 'x');
  assertCoord(z, CELL_XZ_BIAS, 'z');
  return (x + CELL_XZ_BIAS) * CELL_XZ_SPAN + (z + CELL_XZ_BIAS);
};

export const failEval = (file: string, code: string, message: string): never => {
  throw new StructureInputError({
    code,
    file,
    pointer: 'build',
    expected: 'valid structure operation',
    actual: message,
  });
};

export const positiveWallCoordinate = (depth: number): number => 16 + depth;

export { readFacing };

/** Six axis-aligned cube face directions in canonical mesh order. */
export const DIRS6 = CUBE_FACE_DIRECTIONS;

/** Four horizontal cardinal directions. */
export const CARDINALS: readonly CardinalFacing[] = Object.freeze(
  DIRS6.filter((dir): dir is CardinalFacing => CUBE_FACE_FRAMES[dir].axes[0] !== 1),
);

/** Six axis-aligned 3D neighbor offsets, in +X,-X,+Y,-Y,+Z,-Z traversal order. */
export const DIR_OFFSETS6: readonly IntVec3[] = Object.freeze(
  DIRS6.map((dir) => CUBE_FACE_FRAMES[dir])
    .sort((a, b) => a.axes[0] - b.axes[0] || b.normalSign - a.normalSign)
    .map((frame) => frame.normal),
);

/** Four horizontal XZ neighbor offsets, in grid traversal order. */
export const DIRS4: readonly (readonly [number, number])[] = Object.freeze(
  DIR_OFFSETS6.filter(([, y]) => y === 0).map(([x, , z]) => Object.freeze([x, z] as const)),
);

const mapCardinals = <T>(
  project: (direction: CardinalFacing) => T,
): Readonly<Record<CardinalFacing, T>> =>
  Object.freeze(
    Object.fromEntries(CARDINALS.map((dir) => [dir, project(dir)])) as Record<CardinalFacing, T>,
  );

export const CARDINAL_OFFSETS = mapCardinals((dir) => {
  const [x, , z] = CUBE_FACE_FRAMES[dir].normal;
  return Object.freeze([x, z] as const);
});

export const OPPOSITE = mapCardinals((dir) => rotateCardinal(dir, 180));
export const TURN_LEFT = mapCardinals((dir) => rotateCardinal(dir, 270));
export const TURN_RIGHT = mapCardinals((dir) => rotateCardinal(dir, 90));

const NORTH_FORWARD_YAW = mapCardinals(
  (dir) => ((360 - CLOCKWISE_FACING.indexOf(dir) * 90) % 360) as BlockRotation,
);

export const northForwardInstanceYaw = (
  facing: CardinalFacing,
  residualYawDeg = 0,
): BlockRotation => {
  const baseYaw = NORTH_FORWARD_YAW[facing];
  if (residualYawDeg === 0) return baseYaw;
  const deg = baseYaw - residualYawDeg;
  return ((((Math.round(deg / 90) * 90) % 360) + 360) % 360) as BlockRotation;
};

export const voxelAt = (
  grid: { readonly size: IntVec3; readonly voxels: ArrayLike<number> },
  x: number,
  y: number,
  z: number,
): number => {
  const [w, h, d] = grid.size;
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return -1;
  return grid.voxels[(y * d + z) * w + x]!;
};

export const nativeVoxelAt = (grid: StructureGrid, x: number, y: number, z: number): number => {
  const v = voxelAt(grid, x, y, z);
  if (v <= 0) return v;
  const [w, , d] = grid.size;
  return grid.customTags[(y * d + z) * w + x] === null ? v : 0;
};

export const gableCellKey = (dir: CardinalFacing, v: number, y: number, u: number): GableCellKey =>
  `${dir}:${v}:${y}:${u}`;

type StructureMaterialLayer = StructureBakedBatch['layer'];
const BLENDED_LAYER_OPACITY: Readonly<Partial<Record<StructureMaterialLayer, number>>> = {
  translucent: 0.45,
};

export const resolveStructureLayerMaterial = (
  layer: StructureMaterialLayer,
  texture: TextureAsset,
): MaterialPolicy => {
  const masked = layer === 'cutout' || (layer === 'emissive' && texture.renderSides === 'double');
  const opacity = BLENDED_LAYER_OPACITY[layer];
  const base = resolveMaterialPolicy(texture, {
    masked,
    doubleSided: masked || opacity !== undefined || texture.renderSides === 'double',
    emissive: layer === 'emissive' || texture.renderMode === 'emissive',
  });
  return opacity === undefined ? base : { ...base, alphaMode: 'BLEND', opacity };
};

export const structureFrameOffset = (grid: StructureGrid): Vec3 =>
  Object.freeze([-grid.size[0] / 2, grid.originY ?? 0, -grid.size[2] / 2]);

const socketCellPoint = (socket: StructureSocketMeta): Vec3 =>
  Object.freeze([socket.position[0] + 0.5, socket.position[1], socket.position[2] + 0.5]);

export const socketFramePoint = (grid: StructureGrid, socket: StructureSocketMeta): Vec3 => {
  const cell = socketCellPoint(socket);
  const offset = structureFrameOffset(grid);
  return Object.freeze([cell[0] + offset[0], cell[1] + offset[1], cell[2] + offset[2]]);
};

const socketAnchor = (anchor: CompiledAnchor, socket: StructureSocketMeta): CompiledAnchor =>
  Object.freeze({
    ...anchor,
    position: socketCellPoint(socket),
    normal: facingToNormal(socket.normal),
    rotation: Object.freeze([0, facingToYawDegrees(socket.normal), 0] as const),
  });

export const resolveSocketAnchors = (
  grid: StructureGrid,
  hooks: HooksDocument | undefined,
): HooksDocument | undefined => {
  if (!hooks || grid.sockets.length === 0) return hooks;
  const sockets = new Map(grid.sockets.map((s) => [s.id, s]));
  return Object.freeze({
    ...hooks,
    anchors: Object.freeze(
      hooks.anchors.map((a) => {
        const socket = sockets.get(a.id);
        return socket ? socketAnchor(a, socket) : a;
      }),
    ),
  });
};

export const toStructureFrame = (
  grid: StructureGrid,
  hooks: HooksDocument | undefined,
): HooksDocument | undefined =>
  hooks
    ? propagateHooksTransforms(hooks, {
        postTransforms: [{ kind: 'translate', offset: structureFrameOffset(grid) }],
      })
    : hooks;

type Opening = Pick<StructureOpeningMeta, 'wall' | 'from' | 'to'>;
type IndexedOpening = Opening & { readonly order: number };
type OpeningColumn = Map<number, IndexedOpening[]>;
const openingCache = new WeakMap<readonly Opening[], Map<number, OpeningColumn>>();

const addOpeningSpan = (column: OpeningColumn, span: IndexedOpening) => {
  for (let y = span.from[1]; y <= span.to[1]; y++) {
    const row = column.get(y);
    if (row) row.push(span);
    else column.set(y, [span]);
  }
};

const buildOpeningColumns = (openings: readonly Opening[]) => {
  const index = new Map<number, OpeningColumn>();
  for (const [order, { from, to, wall }] of openings.entries()) {
    const span = { from, to, wall, order };
    for (let px = from[0]; px <= to[0]; px++)
      for (let pz = from[2]; pz <= to[2]; pz++) {
        const key = packCellKey(px, pz);
        const column = index.get(key) ?? new Map<number, IndexedOpening[]>();
        index.set(key, column);
        addOpeningSpan(column, span);
      }
  }
  return index;
};

const EMPTY_OPENINGS: readonly IndexedOpening[] = [];

export const openingsAt = (
  openings: readonly Opening[],
  x: number,
  z: number,
  yStart: number,
  yEnd: number,
): readonly IndexedOpening[] => {
  let index = openingCache.get(openings);
  if (!index) {
    index = buildOpeningColumns(openings);
    openingCache.set(openings, index);
  }
  const column = index.get(packCellKey(x, z));
  if (!column) return EMPTY_OPENINGS;
  if (yStart === yEnd) return column.get(yStart) ?? EMPTY_OPENINGS;
  const hits = new Set<IndexedOpening>();
  for (let y = yStart; y <= yEnd; y++) {
    for (const span of column.get(y) ?? EMPTY_OPENINGS) hits.add(span);
  }
  return [...hits].sort((a, b) => a.order - b.order);
};

export const isOpeningCell = (
  openings: readonly Opening[],
  x: number,
  y: number,
  z: number,
): boolean => openingsAt(openings, x, z, y, y).length > 0;

const octagonChamfer = (w: number, d: number): number =>
  w <= 2 || d <= 2 ? 0 : Math.max(1, Math.floor(Math.min(w, d) / 4));

const cornerDist = (x: number, z: number, x0: number, x1: number, z0: number, z1: number): number =>
  Math.min(x - x0 + (z - z0), x1 - x + (z - z0), x - x0 + (z1 - z), x1 - x + (z1 - z));

type CellRole = 'outside' | 'perimeter' | 'interior';
type RoomFootprint = Pick<StructureRoomMeta, 'from' | 'to' | 'shape'>;

export const rowInset = (
  from: IntVec3,
  to: IntVec3,
  shape: RoomFootprint['shape'],
  dz: number,
): number =>
  shape === 'octagon'
    ? Math.max(0, octagonChamfer(to[0] - from[0] + 1, to[2] - from[2] + 1) - dz)
    : 0;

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

export const visitRoomPerimeter = (
  { from, to, shape }: RoomFootprint,
  visit: (x: number, z: number) => void,
): void => {
  visitFootprintBoxes({ from, to, shape }, ([x0, , start], [x1, , end]) => {
    for (let z = start; z <= end; z++) {
      if (z === from[2] || z === to[2]) {
        for (let x = x0; x <= x1; x++) visit(x, z);
      } else {
        visit(x0, z);
        if (x1 !== x0) visit(x1, z);
      }
    }
  });
};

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
  const [x0, , z0] = from;
  const [x1, , z1] = to;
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

export const visitRoomCorners = (
  { from, to, shape }: RoomFootprint,
  visit: (x: number, z: number) => void,
): void => {
  const [x0, , z0] = from;
  const [x1, , z1] = to;
  if (shape !== 'octagon') {
    for (const z of [z0, z1]) for (const x of [x0, x1]) visit(x, z);
    return;
  }
  const c = octagonChamfer(x1 - x0 + 1, z1 - z0 + 1);
  const row = (z: number, inset: number) => {
    visit(x0 + inset, z);
    if (x0 + inset !== x1 - inset) visit(x1 - inset, z);
  };
  row(z0, c);
  if (c === 2) row(z0 + 1, 1);
  if (c > 0) {
    row(z0 + c, 0);
    if (z0 + c !== z1 - c) row(z1 - c, 0);
  }
  if (c === 2) row(z1 - 1, 1);
  if (z0 !== z1) row(z1, c);
};

export const OUTWARD = mapCardinals((dir) => {
  const [x, , z] = CUBE_FACE_FRAMES[dir].normal;
  return Object.freeze([x, z] as const);
});

export const PERP_DIRS = mapCardinals((dir) => {
  const u = CUBE_FACE_FRAMES[dir].axes[1];
  const perpendiculars = CARDINALS.filter((c) => CUBE_FACE_FRAMES[c].axes[0] === u);
  const negative = perpendiculars.find((c) => CUBE_FACE_FRAMES[c].normalSign < 0)!;
  return Object.freeze([negative, OPPOSITE[negative]] as const);
});

export const ROOM_INSIDE = 1;
export const ROOM_NEAR = 2;
const ROOM_AIR = 4;
const ENCLOSED_ROOM_CACHE = new WeakMap<StructureGrid, Uint8Array>();

const markColumn = (
  mask: Uint8Array,
  grid: StructureGrid,
  room: StructureRoomMeta,
  x: number,
  z: number,
) => {
  const [w, h, d] = grid.size;
  if (x < 0 || x >= w || z < 0 || z >= d) return;
  for (let y = Math.max(0, room.from[1] - 1); y <= Math.min(h - 1, room.to[1] + 1); y++) {
    const role = classifyRoomCell(room, x, y, z);
    mask[(y * d + z) * w + x] |=
      ROOM_NEAR | (role === 'outside' ? 0 : ROOM_INSIDE) | (role === 'interior' ? ROOM_AIR : 0);
  }
};

const enclosedMaskFor = (grid: StructureGrid): Uint8Array => {
  let mask = ENCLOSED_ROOM_CACHE.get(grid);
  if (!mask) {
    const [w, h, d] = grid.size;
    mask = new Uint8Array(w * h * d);
    for (const r of grid.rooms) {
      if (!r.enclosed) continue;
      visitFootprintBoxes(r, (from, to) => {
        for (let z = from[2] - 1; z <= to[2] + 1; z++) {
          for (let x = from[0] - 1; x <= to[0] + 1; x++) markColumn(mask!, grid, r, x, z);
        }
      });
    }
    ENCLOSED_ROOM_CACHE.set(grid, mask);
  }
  return mask;
};

export const roomFlagsAt = (grid: StructureGrid, x: number, y: number, z: number): number => {
  const [w, h, d] = grid.size;
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return 0;
  return enclosedMaskFor(grid)[(y * d + z) * w + x]!;
};

export const isInteriorRoomAirCell = (
  grid: StructureGrid,
  x: number,
  y: number,
  z: number,
): boolean => (roomFlagsAt(grid, x, y, z) & ROOM_AIR) !== 0;

interface RotatableBox16 {
  readonly from_16: readonly [number, number, number];
  readonly to_16: readonly [number, number, number];
  readonly pivot_16?: readonly [number, number, number];
  readonly rotation_y_deg?: number;
}

export const effectivePropYaw = (deg = 0): number => (Math.abs(deg) > 0.01 ? deg : 0);

export const propBoxRotation16 = (
  pivot16: readonly [number, number, number],
  rotationYDeg: number,
): Pick<RotatableBox16, 'rotation_y_deg' | 'pivot_16'> => {
  const yaw = effectivePropYaw(rotationYDeg);
  return yaw !== 0 ? { rotation_y_deg: yaw, pivot_16: pivot16 } : {};
};

const QUARTER_TURN_COS_SIN: readonly (readonly [number, number])[] = [
  [1, 0],
  [0, 1],
  [-1, 0],
  [0, -1],
];

const exactQuarterTurn = (deg: number): 0 | 1 | 2 | 3 | null => {
  if (!Number.isFinite(deg)) return null;
  const turns = Math.round(deg / 90);
  if (turns * 90 !== deg) return null;
  return (((turns % 4) + 4) % 4) as 0 | 1 | 2 | 3;
};

const quarterTurnBounds16 = (
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  px: number,
  pz: number,
  turn: 0 | 1 | 2 | 3,
): readonly [number, number, number, number] => {
  const [loX, hiX] = x0 <= x1 ? [x0, x1] : [x1, x0];
  const [loZ, hiZ] = z0 <= z1 ? [z0, z1] : [z1, z0];
  if (turn === 1) return [px - (hiZ - pz), pz + (loX - px), px - (loZ - pz), pz + (hiX - px)];
  if (turn === 2) return [px - (hiX - px), pz - (hiZ - pz), px - (loX - px), pz - (loZ - pz)];
  if (turn === 3) return [px + (loZ - pz), pz - (hiX - px), px + (hiZ - pz), pz - (loX - px)];
  return [loX, loZ, hiX, hiZ];
};

export const boxYawCosSin = (deg?: number): readonly [number, number] => {
  const angle = deg ?? 0;
  if (!Number.isFinite(angle)) return [1, 0];
  const turn = exactQuarterTurn(angle);
  if (turn !== null) return QUARTER_TURN_COS_SIN[turn]!;
  const rad = ((angle % 360) * Math.PI) / 180;
  return [Math.cos(rad), Math.sin(rad)];
};

export const rotateBoxCorner = (
  x: number,
  y: number,
  z: number,
  pivot: readonly [number, number, number] | undefined,
  cos: number,
  sin: number,
): readonly [number, number, number] => {
  if (!pivot || (cos === 1 && sin === 0)) return [x, y, z];
  const [dx, dz] = [x - pivot[0], z - pivot[2]];
  return [pivot[0] + dx * cos - dz * sin, y, pivot[2] + dx * sin + dz * cos];
};

export const rotatedBoxBounds16 = (
  box: RotatableBox16,
): readonly [number, number, number, number] => {
  const [x0, , z0] = box.from_16;
  const [x1, , z1] = box.to_16;
  const deg = box.rotation_y_deg ?? 0;
  if (!box.pivot_16) return [x0, z0, x1, z1];
  const turn = exactQuarterTurn(deg);
  const [px, , pz] = box.pivot_16;
  if (turn !== null) return quarterTurnBounds16(x0, z0, x1, z1, px, pz, turn);
  const [cos, sin] = boxYawCosSin(deg);
  let [minX, minZ, maxX, maxZ] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const cx of [x0, x1]) {
    for (const cz of [z0, z1]) {
      const rx = px + (cx - px) * cos - (cz - pz) * sin;
      const rz = pz + (cx - px) * sin + (cz - pz) * cos;
      minX = Math.min(minX, rx);
      minZ = Math.min(minZ, rz);
      maxX = Math.max(maxX, rx);
      maxZ = Math.max(maxZ, rz);
    }
  }
  return [minX, minZ, maxX, maxZ];
};

const rotatedEdgeRoundoff16 = (box: RotatableBox16): readonly [number, number] => {
  if (!box.pivot_16 || exactQuarterTurn(box.rotation_y_deg ?? 0) !== null) return [0, 0];
  const [px, , pz] = box.pivot_16;
  const [x0, , z0] = box.from_16;
  const [x1, , z1] = box.to_16;
  const dx = Math.max(Math.abs(x0 - px), Math.abs(x1 - px));
  const dz = Math.max(Math.abs(z0 - pz), Math.abs(z1 - pz));
  const localError = 8 * Number.EPSILON * (dx + dz);
  return [
    localError + 2 * Number.EPSILON * Math.abs(px),
    localError + 2 * Number.EPSILON * Math.abs(pz),
  ];
};

const snapGridEdge16 = (edge: number, roundoff: number): number => {
  if (roundoff === 0) return edge;
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  const line = (Math.round(edge / u) || 0) * u;
  return Math.abs(edge - line) <= roundoff ? line : edge;
};

const firstCell16 = (edge: number): number => {
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  const cell = Math.floor(edge / u);
  return cell * u > edge ? cell - 1 : cell === 0 ? 0 : cell;
};

const lastCell16 = (edge: number): number => {
  const cell = firstCell16(edge);
  return cell * SUBVOXEL_UNITS_PER_BLOCK === edge ? cell - 1 : cell;
};

export const boxCellRange16 = (box: RotatableBox16): readonly [number, number, number, number] => {
  const [rx0, rz0, rx1, rz1] = rotatedBoxBounds16(box);
  const [errX, errZ] = rotatedEdgeRoundoff16(box);
  return [
    firstCell16(snapGridEdge16(rx0, errX)),
    firstCell16(snapGridEdge16(rz0, errZ)),
    lastCell16(snapGridEdge16(rx1, errX)),
    lastCell16(snapGridEdge16(rz1, errZ)),
  ];
};

import { readCell, type BrickField } from './bricks';

import { emptyHooksDocument } from '../../hooks/resolve';
import type { CompiledAnchor, HooksDocument } from '../../hooks/contract';
import {
  facingToNormal,
  facingToYawDegrees,
  propagateHooksTransforms,
} from '../../hooks/transform';
import type { Vec3 } from '../../model/identity';
import {
  resolveMaterialPolicy,
  resolvePaneMaterialPolicy,
  type MaterialPolicy,
} from '../../model/materialPolicy';
import { hexToLinearRgb } from '../../textures/colorSpace';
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
  grid: { readonly size: IntVec3; readonly voxels: BrickField },
  x: number,
  y: number,
  z: number,
): number => {
  const [w, h, d] = grid.size;
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return -1;
  return readCell(grid.voxels, (y * d + z) * w + x);
};

/** Regional placement leaves soil in unwritten cells and excavates explicit air. */
export const isUnexcavated = (cell: number, y: number, groundY: number) => cell < 0 && y < groundY;

export const nativeVoxelAt = (grid: StructureGrid, x: number, y: number, z: number): number => {
  if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(z)) return 0;
  const v = voxelAt(grid, x, y, z);
  if (v <= 0) return v;
  const [w, , d] = grid.size;
  return !grid.customTags.has((y * d + z) * w + x) ? v : 0;
};

export const gableCellKey = (dir: CardinalFacing, v: number, y: number, u: number): GableCellKey =>
  `${dir}:${v}:${y}:${u}`;

const BLENDED_LAYER_OPACITY: Readonly<Partial<Record<StructureBakedBatch['layer'], number>>> = {
  translucent: 0.45,
};

export const resolveStructureLayerMaterial = (
  layer: StructureBakedBatch['layer'],
  texture: TextureAsset,
): MaterialPolicy => {
  const pane = texture.metadata?.ashfoxPane;
  if (layer !== 'emissive' && typeof pane === 'string' && texture.paneOptics)
    return resolvePaneMaterialPolicy(hexToLinearRgb(pane), texture.paneOptics);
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

const socketAnchor = (
  anchor: CompiledAnchor | undefined,
  socket: StructureSocketMeta,
  grid: StructureGrid,
): CompiledAnchor => {
  const panel =
    socket.capability &&
    grid.panels?.find(
      (p) => p.opening?.aperture && p.cell.every((x, i) => x === socket.position[i]),
    );
  return Object.freeze({
    ...(panel ? { placement: panel.placement, aperture: panel.opening!.aperture } : {}),
    id: socket.id,
    schema: socket.schema,
    props: {},
    space: '3d' as const,
    ...anchor,
    ...(socket.capability ? { capability: socket.capability } : {}),
    position: socketCellPoint(socket),
    normal: facingToNormal(socket.normal),
    rotation: Object.freeze([0, facingToYawDegrees(socket.normal), 0] as const),
  });
};

export const resolveSocketAnchors = (
  grid: StructureGrid,
  hooks: HooksDocument | undefined,
): HooksDocument | undefined => {
  if (!grid.sockets.length) return hooks;
  const doc = hooks ?? emptyHooksDocument(grid.id);
  const sockets = new Map(grid.sockets.map((s) => [s.id, s]));
  const anchors = doc.anchors.map((a) => {
    const socket = sockets.get(a.id);
    if (!socket) return a;
    if (socket.schema !== a.schema)
      throw new Error('Duplicate structure anchor in ' + grid.id + ': ' + a.id);
    sockets.delete(a.id);
    return socketAnchor(a, socket, grid);
  });
  // Prefab sockets belong to the placed structure, outside the root hook declarations.
  for (const socket of sockets.values())
    if (socket.capability) anchors.push(socketAnchor(undefined, socket, grid));
  return Object.freeze({ ...doc, anchors: Object.freeze(anchors) });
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

type Opening = Pick<StructureOpeningMeta, 'side' | 'from' | 'to'>;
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
  for (const [order, { from, to, side }] of openings.entries()) {
    const span = { from, to, side, order };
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
interface RoomBounds {
  room: StructureRoomMeta;
  from: IntVec3;
  to: IntVec3;
}
const enclosedRooms = new WeakMap<StructureGrid, RoomBounds[]>();
export const roomFlagsAt = (grid: StructureGrid, x: number, y: number, z: number) => {
  const [w, h, d] = grid.size;
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return 0;
  let boxes = enclosedRooms.get(grid);
  if (!boxes) {
    boxes = [];
    for (const room of grid.rooms)
      if (room.enclosed) visitFootprintBoxes(room, (from, to) => boxes!.push({ room, from, to }));
    enclosedRooms.set(grid, boxes);
  }
  let flags = 0;
  for (const { room, from, to } of boxes) {
    if (
      y < room.from[1] - 1 ||
      y > room.to[1] + 1 ||
      x < from[0] - 1 ||
      x > to[0] + 1 ||
      z < from[2] - 1 ||
      z > to[2] + 1
    )
      continue;
    const role = classifyRoomCell(room, x, y, z);
    flags |=
      ROOM_NEAR | (role === 'outside' ? 0 : ROOM_INSIDE) | (role === 'interior' ? ROOM_AIR : 0);
  }
  return flags;
};

export const isInteriorRoomAirCell = (
  grid: StructureGrid,
  x: number,
  y: number,
  z: number,
): boolean => (roomFlagsAt(grid, x, y, z) & ROOM_AIR) !== 0;

/**
 * Maximum total candela per squared hydraulic radius (r_c = 2V/A, half of Cauchy's mean chord)
 * in an enclosed interior cavity. Keeps peak direct wall irradiance below diffuse blowout while
 * leaving large rooms (where sum(I) <= budget) completely unchanged.
 */
const MAX_CAVITY_IRRADIANCE = 28;

/**
 * Energy-conserving scale factor in (0, 1] bounding total room luminous intensity against
 * the squared hydraulic radius (r_c = 2V/A) of the enclosed cavity.
 */
export const cavityLightScale = (
  boundsFrom: readonly [number, number, number],
  boundsTo: readonly [number, number, number],
  totalIntensity: number,
): number => {
  if (!Number.isFinite(totalIntensity) || totalIntensity <= 0) return 1;
  const w = Math.max(1, boundsTo[0] - boundsFrom[0] - 1);
  const h = Math.max(1, boundsTo[1] - boundsFrom[1] - 1);
  const d = Math.max(1, boundsTo[2] - boundsFrom[2] - 1);
  const volume = w * h * d;
  const surfaceArea = 2 * (w * d + w * h + d * h);
  const hydraulicRadius = (2 * volume) / surfaceArea;
  const budget = MAX_CAVITY_IRRADIANCE * hydraulicRadius * hydraulicRadius;
  return totalIntensity > budget ? budget / totalIntensity : 1;
};

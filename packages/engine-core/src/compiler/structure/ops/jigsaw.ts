import { evaluationBlockAt } from '../meta/blockPhysics';
import { publishReadonly } from '../../../readonlyBuffer';
import type { CardinalFacing, IntVec3, StructureOp } from '../../../project/structure/contract';
import { minecraftStateError } from '../../../project/structure/state';
import type {
  StructureFloorMeta,
  StructureGrid,
  StructureOpeningMeta,
  StructureRoomMeta,
  StructureSocketMeta,
} from '../contract';
import { applyFacadeTarget } from './facade';
import { emitRoof } from '../roof/roof';
import type { RoofVoxelAccess } from '../roof/roofTypes';
import { emitStaircase, type StaircaseGeometry } from './staircase';
import { assertCatalogBlock } from '../tiles/blockCheck';
import { packVoxelKey } from '../tiles/voxelKey';
import {
  applyFrame,
  applyLinear,
  type FrameTransform,
  CARVED_AIR,
  failEval,
  pickWeightedState,
  type EvalState,
  type VoxelWrite,
} from '../weather/weathering';

export interface JigsawBlockEntity {
  readonly pos: IntVec3;
  readonly stateString: string;
  readonly id: 'minecraft:jigsaw';
  readonly name: string;
  readonly target: string;
  readonly pool: string;
  readonly finalState: string;
  readonly joint: 'rollable' | 'aligned';
}

const ORIENTATION_BY_FACING: Readonly<Record<CardinalFacing, string>> = {
  north: 'north_up',
  south: 'south_up',
  east: 'east_up',
  west: 'west_up',
};

const jigsawOrientationFor = (facing: CardinalFacing): string => ORIENTATION_BY_FACING[facing];

const resourceLocation = (raw: string): string => {
  const clean = raw.toLowerCase().replace(/[^a-z0-9_.:/-]/gu, '_');
  return clean.includes(':') ? clean : `ashfox:${clean}`;
};

const toJigsawEntity = (
  grid: StructureGrid,
  socket: StructureSocketMeta,
): JigsawBlockEntity | null => {
  const [w, h, d] = grid.size;
  const x = Math.floor(socket.position[0]);
  const y = Math.floor(socket.position[1]);
  const z = Math.floor(socket.position[2]);
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return null;
  const idx = (y * d + z) * w + x;
  const stateIdx = grid.voxels[idx]!;
  const finalState = stateIdx > 0 ? (grid.states[stateIdx] ?? 'minecraft:air') : 'minecraft:air';
  return {
    pos: [x, y, z],
    stateString: `minecraft:jigsaw[orientation=${jigsawOrientationFor(socket.normal)}]`,
    id: 'minecraft:jigsaw',
    name: resourceLocation(socket.id),
    target: socket.target ? resourceLocation(socket.target) : 'minecraft:empty',
    pool: socket.pool ? resourceLocation(socket.pool) : 'minecraft:empty',
    finalState,
    joint:
      socket.schema === 'std.road' || socket.schema === 'std.courtyard' ? 'rollable' : 'aligned',
  };
};

export const collectJigsawEntities = (
  grid: StructureGrid,
): ReadonlyMap<number, JigsawBlockEntity> => {
  const byPos = new Map<number, JigsawBlockEntity>();
  for (const socket of grid.sockets) {
    const entity = toJigsawEntity(grid, socket);
    if (entity) byPos.set(packVoxelKey(entity.pos[0], entity.pos[1], entity.pos[2]), entity);
  }
  return byPos;
};

const roomWallCenter = (room: StructureRoomMeta, wall: CardinalFacing): IntVec3 => {
  const cx = Math.floor((room.from[0] + room.to[0]) / 2);
  const cz = Math.floor((room.from[2] + room.to[2]) / 2);
  const y = room.from[1] + 1;
  if (wall === 'north') return [cx, y, room.from[2]];
  if (wall === 'south') return [cx, y, room.to[2]];
  return wall === 'west' ? [room.from[0], y, cz] : [room.to[0], y, cz];
};

const roomAnchorPosition = (
  room: StructureRoomMeta,
  offset: IntVec3,
  frame: FrameTransform,
): IntVec3 => {
  // A reversed axis puts the authored minimum at the opposite grid corner.
  const [sx, , sz] = applyLinear([1, 0, 1], frame);
  const [dx, dy, dz] = applyLinear(offset, frame);
  return [
    (sx < 0 ? room.to[0] : room.from[0]) + dx,
    room.from[1] + dy,
    (sz < 0 ? room.to[2] : room.from[2]) + dz,
  ];
};

export const buildSocketMeta = (
  { name, schema, room: roomName, pool, target }: Extract<StructureOp, { op: 'anchor' }>,
  at: IntVec3 | null,
  rooms: ReadonlyMap<string, StructureRoomMeta>,
  frame: FrameTransform,
  direction: CardinalFacing | undefined,
  fail: (code: string, msg: string) => never,
): StructureSocketMeta => {
  const room = roomName === undefined ? undefined : rooms.get(roomName);
  let position: IntVec3;
  if (room && at) position = roomAnchorPosition(room, at, frame);
  else if (room && direction) position = roomWallCenter(room, direction);
  else if (roomName === undefined && at) position = applyFrame(at, frame);
  else return fail('structure.unknown-room', `Unknown room in anchor "${name}"`);
  return {
    id: name,
    position,
    normal: direction ?? 'south',
    schema,
    ...(pool ? { pool } : {}),
    ...(target ? { target } : {}),
  };
};

type OpeningIndex = Map<string, Map<CardinalFacing, StructureOpeningMeta[]>>;

// Each evaluation owns one ordered output array across all facade operations.
const openingIndexes = new WeakMap<StructureOpeningMeta[], OpeningIndex>();

const wallBucket = (index: OpeningIndex, room: string, wall: CardinalFacing) => {
  let walls = index.get(room);
  if (!walls) {
    walls = new Map();
    index.set(room, walls);
  }
  let bucket = walls.get(wall);
  if (!bucket) {
    bucket = [];
    walls.set(wall, bucket);
  }
  return bucket;
};

const openingIndex = (openings: StructureOpeningMeta[]): OpeningIndex => {
  const existing = openingIndexes.get(openings);
  if (existing) return existing;
  const index: OpeningIndex = new Map();
  for (const opening of openings) wallBucket(index, opening.room, opening.wall).push(opening);
  openingIndexes.set(openings, index);
  return index;
};

export const runFacadeOp = (
  ownerPath: string,
  op: Extract<StructureOp, { op: 'facade' }>,
  rooms: ReadonlyMap<string, StructureRoomMeta>,
  openings: StructureOpeningMeta[],
  put: (x: number, y: number, z: number, state: string, alias: string | null) => void,
  carve: (x: number, y: number, z: number) => void,
  resolve: (
    key: string,
    owner: string,
    pos: IntVec3,
  ) => { readonly state: string; readonly assetAlias: string | null },
  fail: (code: string, msg: string) => never,
): void => {
  const index = openingIndex(openings);
  for (const target of op.targets) {
    const room = rooms.get(target.room);
    if (!room) return fail('structure.unknown-room', `Unknown room "${target.room}" in facade`);
    const wallOpenings = wallBucket(index, room.name, target.wall);
    const start = wallOpenings.length;
    try {
      applyFacadeTarget(
        {
          ownerPath,
          room,
          wall: target.wall,
          wallOpenings,
          put,
          carve,
          resolve,
          fail,
        },
        op.openings,
      );
    } catch (error) {
      wallOpenings.length = start;
      throw error;
    }
    for (let i = start; i < wallOpenings.length; i++) openings.push(wallOpenings[i]!);
  }
};

export const runStaircaseOp = (
  ownerPath: string,
  grid: Pick<EvalState, 'size' | 'voxels' | 'states'>,
  op: Extract<StructureOp, { op: 'staircase' }>,
  at: readonly [number, number],
  yFrom: number,
  yTo: number,
  room: StructureRoomMeta | null,
  openings: readonly StructureOpeningMeta[],
  put: (x: number, y: number, z: number, state: string, alias: string | null) => void,
  carve: (x: number, y: number, z: number) => void,
  resolve: (
    key: string,
    owner: string,
    pos: IntVec3,
  ) => { readonly state: string; readonly assetAlias: string | null },
  fail: (code: string, msg: string) => never,
): StaircaseGeometry => {
  return emitStaircase(
    {
      ownerPath,
      size: grid.size,
      room,
      openings,
      blockAt: (x, y, z) => evaluationBlockAt(grid, x, y, z),
      put,
      carve,
      resolve,
      fail,
    },
    {
      style: op.style,
      at,
      yFrom,
      yTo,
      facing: op.facing,
      width: op.width ?? 1,
      stair: op.stair,
      landing: op.landing,
      rail: op.rail,
      headroom: op.headroom ?? 3,
    },
  );
};

const resolveRoofBounds = (
  on: string | undefined,
  size: IntVec3,
  explicitFrom: IntVec3 | null,
  explicitTo: IntVec3 | null,
  rooms: ReadonlyMap<string, StructureRoomMeta>,
  fail: (code: string, msg: string) => never,
): { readonly from: IntVec3; readonly to: IntVec3 } => {
  if (!on) return { from: explicitFrom!, to: explicitTo! };
  const targets =
    on === 'all'
      ? [...rooms.values()]
      : [rooms.get(on)].filter((r): r is StructureRoomMeta => Boolean(r));
  if (targets.length === 0) fail('structure.unknown-room', `Unknown roof room "${on}"`);
  return {
    from: [
      Math.min(...targets.map((r) => r.from[0])),
      Math.max(...targets.map((r) => r.to[1])),
      Math.min(...targets.map((r) => r.from[2])),
    ],
    to: [
      Math.max(...targets.map((r) => r.to[0])),
      size[1] - 1,
      Math.max(...targets.map((r) => r.to[2])),
    ],
  };
};

export const runRoofOp = (
  ownerPath: string,
  size: IntVec3,
  op: Extract<StructureOp, { op: 'roof' }>,
  explicitFrom: IntVec3 | null,
  explicitTo: IntVec3 | null,
  rooms: ReadonlyMap<string, StructureRoomMeta>,
  put: (x: number, y: number, z: number, state: string, alias: string | null) => void,
  carve: (x: number, y: number, z: number) => void,
  resolve: (
    key: string,
    owner: string,
    pos?: IntVec3,
  ) => { readonly state: string; readonly assetAlias: string | null },
  fail: (code: string, msg: string) => never,
  canPlace?: (x: number, y: number, z: number, kind: 'roof' | 'gable' | 'soffit') => boolean,
  access?: RoofVoxelAccess,
) => {
  const { from, to } = resolveRoofBounds(op.on, size, explicitFrom, explicitTo, rooms, fail);
  return emitRoof(
    {
      style: op.style,
      axis: op.axis,
      from,
      to,
      overhang: op.overhang ?? 0,
      pitch: op.pitch ?? 'standard',
      stair: op.stair,
      trim: op.trim,
      ridge: op.ridge,
      gable: op.gable,
      underEave: op.underEave,
      battlement: op.battlement,
      canPlace,
      access,
      dormers: op.dormers,
      chimneys: op.chimneys,
    },
    rooms,
    put,
    carve,
    resolve,
    ownerPath,
  );
};

export const finalizeEvaluatedGrid = (
  root: {
    readonly id: string;
    readonly dataVersion: number;
    readonly density: 1 | 2;
    readonly seed: number;
  },
  size: IntVec3,
  voxels: Int32Array,
  states: readonly string[],
  customTags: readonly (string | null)[],
  floors: readonly StructureFloorMeta[],
  rooms: readonly StructureRoomMeta[],
  openings: readonly StructureOpeningMeta[],
  sockets: readonly StructureSocketMeta[],
  hasRoofTrim: boolean,
  roofCount: number,
  dormerCount: number,
  chimneyCount: number,
  stats: {
    readonly roomCount: number;
    readonly facadeCount: number;
    readonly stairCount: number;
    readonly weatheringCount: number;
    readonly rawSetCount: number;
  },
  customPlacements: StructureGrid['customPlacements'],
  interiors?: StructureGrid['interiors'],
): StructureGrid => ({
  id: root.id,
  dataVersion: root.dataVersion,
  density: root.density,
  seed: root.seed,
  size,
  states,
  voxels: publishReadonly(voxels),
  customTags,
  customPlacements,
  floors,
  rooms,
  openings,
  sockets,
  hasRoofTrim,
  roofCount,
  dormerCount,
  chimneyCount,
  semanticStats: Object.freeze({ ...stats }),
  ...(interiors && interiors.length > 0 ? { interiors } : {}),
});

const stateIndex = (state: EvalState, blockState: string): number => {
  const existing = state.stateToIdx.get(blockState);
  if (existing !== undefined) return existing;
  const idx = state.states.length;
  state.states.push(blockState);
  state.stateToIdx.set(blockState, idx);
  return idx;
};

export const resolvePaletteEntry = (
  state: EvalState,
  keyOrState: string,
  ownerPath: string,
  pos: IntVec3 = [0, 0, 0],
): { readonly state: string; readonly assetAlias: string | null } => {
  if (keyOrState.includes(':')) {
    const error = minecraftStateError(keyOrState);
    if (error !== null) {
      return failEval(ownerPath, 'structure.invalid-block', `Invalid "${keyOrState}": ${error}`);
    }
    assertCatalogBlock(ownerPath, keyOrState);
    return { state: keyOrState, assetAlias: null };
  }
  const ownerUnit = state.units.get(ownerPath)!;
  const rootUnit = state.units.get(state.rootPath)!;
  const targetOwner = keyOrState in ownerUnit.palette ? ownerPath : state.rootPath;
  const entry = ownerUnit.palette[keyOrState] ?? rootUnit.palette[keyOrState];
  if (!entry) {
    return failEval(ownerPath, 'structure.unknown-block', `Unknown palette key "${keyOrState}"`);
  }
  state.usedPaletteKeys.get(targetOwner)?.add(keyOrState);
  if (entry.kind === 'block') {
    assertCatalogBlock(targetOwner, entry.state);
    return { state: entry.state, assetAlias: null };
  }
  if (entry.kind === 'mix') {
    for (const option of entry.entries) assertCatalogBlock(targetOwner, option.state);
    return { state: pickWeightedState(entry.entries, state.seed, pos), assetAlias: null };
  }
  assertCatalogBlock(targetOwner, entry.fallback);
  state.usedImports.get(targetOwner)?.add(entry.alias);
  return { state: entry.fallback, assetAlias: `${targetOwner}#${entry.alias}` };
};

export const putVoxel = (
  state: EvalState,
  ownerPath: string,
  pos: IntVec3,
  blockState: VoxelWrite,
  assetAlias: string | null,
  protectAir = false,
): void => {
  const [w, h, d] = state.size;
  const [x, y, z] = pos;
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) {
    failEval(ownerPath, 'structure.out-of-bounds', `(${x}, ${y}, ${z}) outside (${w}, ${h}, ${d})`);
  }
  const index = (y * d + z) * w + x;
  // A carve only reserves space against foliage until the next write.
  state.carvedAir[index] = blockState === CARVED_AIR ? 1 : 0;
  if (blockState === CARVED_AIR || blockState === 'minecraft:air') {
    state.voxels[index] = 0;
    state.customTags[index] = null;
    if (protectAir) state.protectedAir[index] = 1;
    return;
  }
  state.voxels[index] = stateIndex(state, blockState);
  state.customTags[index] = assetAlias;
};

export const putUnprotected = (
  state: EvalState,
  ownerPath: string,
  pos: IntVec3,
  blockState: string,
  assetAlias: string | null,
): void => {
  const [w, _h, d] = state.size;
  if (!state.protectedAir[(pos[1] * d + pos[2]) * w + pos[0]]) {
    putVoxel(state, ownerPath, pos, blockState, assetAlias);
  }
};

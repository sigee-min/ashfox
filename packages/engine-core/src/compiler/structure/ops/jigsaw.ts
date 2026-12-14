import type { BlockState } from '../../../project/structure/block';
import { internGridState } from '../tiles/blocks';
import { readPaletteState } from '../../../project/structure/block';
import { markPaletteReference } from './hygiene';
import { evaluationBlockAt } from '../meta/blockPhysics';
import { publishReadonly } from '../../../readonlyBuffer';
import type {
  CardinalFacing,
  IntVec3,
  StructureOp,
  StructurePaletteEntry,
} from '../../../project/structure/contract';
import { MAX_STRUCTURE_OPS } from '../../../project/structure/contract';
import { minecraftStateError } from '../../../project/structure/state';
import type {
  StructureFloorMeta,
  StructureGrid,
  StructureOpeningMeta,
  StructureRoomMeta,
  StructureSocketMeta,
} from '../contract';
import { createOpeningPlan, reserveCore, type OpeningCells } from './openingPlan';
import { wallOrientation } from './wallFrame';
import { stageFacadeTarget } from './facade';
import { emitRoof } from '../roof/roof';
import type { RoofVoxelAccess } from '../roof/roofTypes';
import { emitStaircase, type StaircaseGeometry } from './staircase';
import { assertCatalogBlock } from '../tiles/blockCheck';
import {
  applyFrame,
  applyLinear,
  type FrameTransform,
  CARVED_AIR,
  failEval,
  prepareWeightedPalette,
  type EvalState,
  type VoxelWrite,
  type PaletteResolution,
  type PreparedPalette,
} from '../weather/weathering';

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

// Physical trim and opening cells can be shared by intersecting walls.
const openingIndexes = new WeakMap<StructureOpeningMeta[], OpeningCells>();

const openingIndex = (
  openings: StructureOpeningMeta[],
  fail: (code: string, message: string) => never,
): OpeningCells => {
  const existing = openingIndexes.get(openings);
  if (existing) return existing;
  const index: OpeningCells = new Map();
  for (const opening of openings) reserveCore(index, index, opening, fail);
  openingIndexes.set(openings, index);
  return index;
};

export const runFacadeOp = (
  blocks: import('../tiles/catalog').BlockCatalog,
  ownerPath: string,
  op: Extract<StructureOp, { op: 'facade' }>,
  frame: FrameTransform,
  rooms: ReadonlyMap<string, StructureRoomMeta>,
  openings: StructureOpeningMeta[],
  put: (x: number, y: number, z: number, state: BlockState, alias: string | null) => void,
  carve: (x: number, y: number, z: number) => void,
  resolve: (
    key: string,
    owner: string,
    pos: IntVec3,
  ) => { readonly state: BlockState; readonly assetAlias: string | null },
  fail: (code: string, msg: string) => never,
): void => {
  const plan = createOpeningPlan({ cells: openingIndex(openings, fail), put, carve, fail });
  const added = op.targets.flatMap((target) => {
    const room = rooms.get(target.room);
    if (!room) return fail('structure.unknown-room', `Unknown room "${target.room}" in facade`);
    return stageFacadeTarget(
      { blocks, ownerPath, room, ...wallOrientation(target.wall, frame), resolve, fail },
      op.openings,
      plan,
    );
  });
  plan.commit();
  for (const opening of added) openings.push(opening);
};

export const runStaircaseOp = (
  ownerPath: string,
  grid: Pick<EvalState, 'size' | 'voxels' | 'states' | 'opCount'>,
  op: Extract<StructureOp, { op: 'staircase' }> & { readonly mirrored: boolean },
  at: readonly [number, number],
  yFrom: number,
  yTo: number,
  room: StructureRoomMeta | null,
  openings: readonly StructureOpeningMeta[],
  put: (x: number, y: number, z: number, state: BlockState, alias: string | null) => void,
  carve: (x: number, y: number, z: number) => void,
  resolve: (
    key: string,
    owner: string,
    pos: IntVec3,
  ) => { readonly state: BlockState; readonly assetAlias: string | null },
  fail: (code: string, msg: string) => never,
): StaircaseGeometry => {
  return emitStaircase(
    {
      ownerPath,
      size: grid.size,
      reserve: (work) => {
        grid.opCount += work;
        if (grid.opCount > MAX_STRUCTURE_OPS)
          fail('structure.budget', 'Staircase exceeds structure evaluation budget');
      },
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
      mirrored: op.mirrored,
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

export const runRoofOp = (
  ownerPath: string,
  op: Extract<StructureOp, { op: 'roof' }>,
  explicitFrom: IntVec3 | null,
  explicitTo: IntVec3 | null,
  { rooms, roofBounds, catalog }: Pick<EvalState, 'rooms' | 'roofBounds' | 'catalog'>,
  put: (x: number, y: number, z: number, state: BlockState, alias: string | null) => void,
  carve: (x: number, y: number, z: number) => void,
  resolve: (
    key: string,
    owner: string,
    pos?: IntVec3,
  ) => { readonly state: BlockState; readonly assetAlias: string | null },
  fail: (code: string, msg: string) => never,
  access?: RoofVoxelAccess,
) => {
  const target = op.on ? roofBounds(op.on) : { from: explicitFrom!, to: explicitTo! };
  if (!target) return fail('structure.unknown-room', `Unknown roof room "${op.on}"`);
  const { from, to } = target;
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
      access,
      dormers: op.dormers,
      chimneys: op.chimneys,
    },
    rooms,
    put,
    carve,
    (key, owner, pos) => {
      const result = resolve(key, owner, pos);
      return {
        ...result,
        definition: catalog.blocks.get(result.state.block)?.value,
      };
    },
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
  states: StructureGrid['states'],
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

export const resolvePaletteEntry = (
  state: EvalState,
  keyOrState: string,
  ownerPath: string,
  pos: IntVec3 = [0, 0, 0],
): PaletteResolution => {
  const material = preparePaletteEntry(state, keyOrState, ownerPath);
  return typeof material === 'function' ? material(pos) : material;
};

export const preparePaletteEntry = (
  state: EvalState,
  keyOrState: string,
  ownerPath: string,
): PreparedPalette => {
  if (keyOrState.includes(':')) {
    const error = minecraftStateError(keyOrState);
    if (error !== null) {
      return failEval(ownerPath, 'structure.invalid-block', `Invalid "${keyOrState}": ${error}`);
    }
    const parsed = readPaletteState(keyOrState);
    assertCatalogBlock(state.catalog.blocks, ownerPath, parsed);
    return { state: parsed, assetAlias: null };
  }
  const targetOwner = markPaletteReference(state, ownerPath, keyOrState);
  const entry = state.units.get(targetOwner)!.palette[keyOrState];
  if (!entry && state.catalog.blocks.has(keyOrState))
    return { state: { block: keyOrState }, assetAlias: null };
  if (!entry) {
    return failEval(ownerPath, 'structure.unknown-block', `Unknown palette key "${keyOrState}"`);
  }
  let palette = state.palettes.get(targetOwner);
  if (!palette) {
    palette = new Map();
    state.palettes.set(targetOwner, palette);
  }
  const cached = palette.get(keyOrState);
  if (cached) return cached;
  const prepared = prepareNamedEntry(state, state.seed, targetOwner, entry);
  palette.set(keyOrState, prepared);
  return prepared;
};

const prepareNamedEntry = (
  state: EvalState,
  seed: number,
  targetOwner: string,
  entry: StructurePaletteEntry,
): PreparedPalette => {
  if (entry.kind === 'block') {
    const parsed = readPaletteState(entry.state);
    assertCatalogBlock(state.catalog.blocks, targetOwner, parsed);
    return { state: parsed, assetAlias: null };
  }
  if (entry.kind === 'mix') {
    return prepareWeightedPalette(
      entry.entries.map(({ state, weight }) => ({ weight, state: readPaletteState(state) })),
      seed,
      (block) => assertCatalogBlock(state.catalog.blocks, targetOwner, block),
    );
  }
  const parsed = readPaletteState(entry.fallback);
  assertCatalogBlock(state.catalog.blocks, targetOwner, parsed);
  return { state: parsed, assetAlias: `${targetOwner}#${entry.alias}` };
};

export const isEmptyWrite = (
  blockState: VoxelWrite,
): blockState is typeof CARVED_AIR | (BlockState & { block: 'air' }) =>
  blockState === CARVED_AIR || blockState.block === 'air';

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
  if (isEmptyWrite(blockState)) {
    state.voxels[index] = 0;
    state.customTags[index] = null;
    if (protectAir) state.protectedAir[index] = 1;
    return;
  }
  state.voxels[index] = internGridState(
    state.catalog.blocks,
    state.states,
    state.stateToIdx,
    blockState,
  );
  state.customTags[index] = assetAlias;
};

export const putUnprotected = (
  state: EvalState,
  ownerPath: string,
  pos: IntVec3,
  blockState: BlockState,
  assetAlias: string | null,
): void => {
  const [w, _h, d] = state.size;
  if (!state.protectedAir[(pos[1] * d + pos[2]) * w + pos[0]]) {
    putVoxel(state, ownerPath, pos, blockState, assetAlias);
  }
};

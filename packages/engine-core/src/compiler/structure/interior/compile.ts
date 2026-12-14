import { AIR_STATE } from '../../../project/structure/block';
import type { CardinalFacing, IntVec3 } from '../../../project/structure/contract';
import type { InteriorRoomOp } from '../../../project/structure/interiorDef';

import {
  qualifyCustomAssetKey,
  type StructureOpeningMeta,
  type StructureRoomMeta,
  type StructureStairMeta,
} from '../contract';
import { voxelAt } from '../gridQuery';
import { gridOccupancyQuery, type GridOccupancyQuery } from '../meta/blockPhysics';
import { putVoxel, resolvePaletteEntry } from '../ops/jigsaw';
import { assertCatalogTile } from '../tiles/blockCheck';
import { describeBlockState, resolveGridState } from '../tiles/blocks';
import { IDENTITY_FRAME, type EvalState, type FrameTransform } from '../weather/weathering';
import { evaluateInteriorAudit } from './audit';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type AlcoveVolumeSpec,
  type FramedInteriorRoomOp,
  type InteriorPropSpec,
  type InteriorRoomInput,
  type InteriorRoomPalette,
  type InteriorStairSpan,
  type InteriorSubVoxelIR,
} from './contract';
import type { CompiledInteriorRoom } from './types';
import { transformInteriorOpByFrame } from './frameOp';
import { lowerInteriorAstToInput } from './lowerAst';
import { lowerInteriorToVanillaNbt } from './nbtLower';
import { resolveContactAoStrength } from './contactAo';
import { resolveStructuralOccupancy } from './occupancy';
import { indexRoomFixtures } from './roomFixtures';
import { buildInteriorShell } from './shell';
import { solveInteriorLayout } from './solver';
import { emitPlayableInteriorMeta } from './metaHooks';

import { generateInteriorSunShafts } from './sunShaft';
import { resolveRoomGlazing } from './glazing';
import { buildSculptedVolumes } from './volume';
import { alcoveCarveCells, resolveAlcoveGeometry, type AlcoveCarveSpec } from './volumeOps';
import { WALL_INWARD } from './zoneRect';

const collectCorbelCandidates = (room: StructureRoomMeta): readonly IntVec3[] => {
  if (room.from[1] <= 0) return [];
  const y = room.from[1] - 1;
  const out: IntVec3[] = [];
  for (let x = room.from[0]; x <= room.to[0]; x += 1) {
    out.push([x, y, room.from[2]], [x, y, room.to[2]]);
  }
  for (let z = room.from[2] + 1; z < room.to[2]; z += 1) {
    out.push([room.from[0], y, z], [room.to[0], y, z]);
  }
  return out;
};

const isOpeningColumn = (
  openings: readonly StructureOpeningMeta[],
  wall: CardinalFacing,
  x: number,
  z: number,
): boolean =>
  openings.some(
    (op) =>
      op.wall === wall && x >= op.from[0] && x <= op.to[0] && z >= op.from[2] && z <= op.to[2],
  );

const isFragileOutwardBlock = (state: EvalState, x: number, y: number, z: number): boolean => {
  const v = voxelAt(state, x, y, z);
  if (v <= 0) return false;
  return state.states[v]!.descriptor.shape !== 'full';
};

const canCarveAlcoveCell = (
  state: EvalState,
  carve: AlcoveCarveSpec,
  openings: readonly StructureOpeningMeta[],
): boolean => {
  if (carve.depth_16 <= 0) return false;
  const [w, h, d] = state.size;
  const [x, y, z] = carve.pos;
  if (x < 0 || y <= 0 || z < 0 || x >= w || y >= h - 1 || z >= d) return false;
  if (isOpeningColumn(openings, carve.wall, x, z)) return false;
  const cur = voxelAt(state, x, y, z);
  if (cur <= 0) return false;
  const curState = state.states[cur]!;
  const curShape = describeBlockState(curState).shape;
  if (curShape === 'door' || curShape === 'pane') return false;
  const [ix, iz] = WALL_INWARD[carve.wall];
  const backing = voxelAt(state, x - ix, y, z - iz);
  if (backing <= 0 || isFragileOutwardBlock(state, x - ix, y, z - iz)) return false;
  if (!describeBlockState(state.states[backing]!).solidOpaque) return false;
  return voxelAt(state, x + ix, y, z + iz) <= 0;
};

const isAlcoveThickWall = (
  state: EvalState,
  room: InteriorRoomInput,
  spec: AlcoveVolumeSpec,
  openings: readonly StructureOpeningMeta[],
): boolean => {
  const geometry = resolveAlcoveGeometry(room, spec);
  if (!geometry || geometry.depth <= 0) return false;
  for (const carve of alcoveCarveCells(geometry)) {
    if (!canCarveAlcoveCell(state, carve, openings)) return false;
  }
  return true;
};

const resolveAlcoveThickWalls = (
  state: EvalState,
  room: InteriorRoomInput,
  openings: readonly StructureOpeningMeta[],
): ReadonlyMap<string, boolean> => {
  const out = new Map<string, boolean>();
  for (const vol of room.volumes) {
    if (vol.kind === 'alcove') {
      out.set(vol.id, isAlcoveThickWall(state, room, vol, openings));
    }
  }
  return out;
};

const applyVolumeCarvesToGrid = (
  state: EvalState,
  ownerPath: string,
  carves: readonly AlcoveCarveSpec[],
  doorways: readonly IntVec3[],
  sunkenCells: readonly IntVec3[],
  openings: readonly StructureOpeningMeta[],
): void => {
  for (const c of carves) {
    if (canCarveAlcoveCell(state, c, openings))
      putVoxel(state, ownerPath, c.pos, AIR_STATE, null, true);
  }
  for (const p of doorways) {
    putVoxel(state, ownerPath, p, AIR_STATE, null, true);
    putVoxel(state, ownerPath, [p[0], p[1] + 1, p[2]], AIR_STATE, null, true);
  }
  const [w, h, d] = state.size;
  for (const [x, y, z] of sunkenCells) {
    if (x >= 0 && x < w && y >= 0 && y < h && z >= 0 && z < d) {
      putVoxel(
        state,
        ownerPath,
        [x, y, z],
        { block: 'oak_slab', properties: { type: 'bottom' } },
        null,
        true,
      );
    }
  }
};

const bindPlacement = (
  state: EvalState,
  ownerPath: string,
  spec: InteriorPropSpec,
): InteriorPropSpec => {
  if (!spec.asset_alias) return spec;
  const entry = resolvePaletteEntry(state, spec.asset_alias, ownerPath);
  const asset_alias = entry.assetAlias ?? qualifyCustomAssetKey(ownerPath, spec.asset_alias);
  const profile = state.catalog.profiles?.get(asset_alias);
  if (!profile) return { ...spec, asset_alias };
  const { min, max } = profile.bounds;
  const size = [
    Math.max(1, Math.ceil(max[0] - min[0])),
    Math.max(1, Math.ceil(max[2] - min[2])),
  ] as const;
  const mount_on =
    profile.mount === 'wall' || profile.mount === 'ceiling' ? profile.mount : spec.mount_on;
  const material = resolveGridState(state.catalog.blocks, entry.state).descriptor.material;
  return { ...spec, asset_alias, profile, material, size, ...(mount_on ? { mount_on } : {}) };
};

const hasUpperRoomFloorAt = (
  rooms: readonly StructureRoomMeta[],
  self: StructureRoomMeta,
  x: number,
  y: number,
  z: number,
): boolean =>
  rooms.some(
    (r) =>
      r !== self &&
      x >= r.from[0] &&
      x <= r.to[0] &&
      z >= r.from[2] &&
      z <= r.to[2] &&
      y >= r.from[1] &&
      y <= r.to[1],
  );

const findRoofCoverY = (state: EvalState, x: number, yStart: number, z: number): number => {
  const [, h] = state.size;
  for (let y = yStart; y < h; y += 1) {
    if (voxelAt(state, x, y, z) > 0) return y;
  }
  return -1;
};

const isHangingBelowCell = (state: EvalState, x: number, yBelow: number, z: number): boolean => {
  const v = voxelAt(state, x, yBelow, z);
  if (v <= 0) return false;
  const blockState = state.states[v]!;
  const { shape } = describeBlockState(blockState);
  return (
    blockState.properties?.hanging === 'true' || shape === 'post' || blockState.descriptor.hanging
  );
};

interface TrussCeilingColumn {
  readonly x: number;
  readonly z: number;
  readonly yRoof: number;
}

const clearTrussCeilingCell = (
  state: EvalState,
  ownerPath: string,
  y: number,
  { x, z, yRoof }: TrussCeilingColumn,
): void => {
  if (voxelAt(state, x, y, z) <= 0) return;
  if (!isHangingBelowCell(state, x, y - 1, z)) {
    putVoxel(state, ownerPath, [x, y, z], AIR_STATE, null, true);
    return;
  }
  for (let cy = y; cy < yRoof; cy += 1) {
    putVoxel(state, ownerPath, [x, cy, z], { block: 'chain' }, null, true);
  }
};

/** Validate every interior column before allowing any ceiling mutation. */
const planTrussCeiling = (
  state: EvalState,
  room: StructureRoomMeta,
  rooms: readonly StructureRoomMeta[],
): readonly TrussCeilingColumn[] | null => {
  const y = room.to[1];
  const columns: TrussCeilingColumn[] = [];
  for (let z = room.from[2] + 1; z <= room.to[2] - 1; z += 1) {
    for (let x = room.from[0] + 1; x <= room.to[0] - 1; x += 1) {
      if (hasUpperRoomFloorAt(rooms, room, x, y, z)) return null;
      const yRoof = findRoofCoverY(state, x, y + 1, z);
      if (yRoof < 0) return null;
      if (yRoof > y + 1) columns.push({ x, z, yRoof });
    }
  }
  return columns;
};

const clearOpenTrussCeiling = (
  state: EvalState,
  ownerPath: string,
  room: StructureRoomMeta,
  rooms: readonly StructureRoomMeta[],
  input: Pick<InteriorRoomInput, 'architecture' | 'volumes'>,
): void => {
  if (
    input.architecture.ceiling !== 'open_truss' &&
    !input.volumes.some((v) => v.kind === 'open_truss')
  ) {
    return;
  }
  const columns = planTrussCeiling(state, room, rooms);
  if (columns === null) return;
  for (const column of columns) clearTrussCeilingCell(state, ownerPath, room.to[1], column);
};

const reconcileRoomVoxels = (
  state: EvalState,
  ownerPath: string,
  volumes: ReturnType<typeof buildSculptedVolumes>,
  roomOpenings: readonly StructureOpeningMeta[],
  room: StructureRoomMeta,
  rooms: readonly StructureRoomMeta[],
  input: InteriorRoomInput,
): void => {
  applyVolumeCarvesToGrid(
    state,
    ownerPath,
    volumes.alcove_carve_specs,
    volumes.doorway_clearances,
    volumes.sunken_cells,
    roomOpenings,
  );
  clearOpenTrussCeiling(state, ownerPath, room, rooms, input);
};

/** Authored tile ids (architecture and volume trim) are checked whether or not a box uses them. */
const assertAuthoredTiles = (
  state: EvalState,
  ownerPath: string,
  input: InteriorRoomInput,
): void => {
  const trim = input.architecture.trim_tile;
  if (trim !== undefined) assertCatalogTile(state.catalog.surfaces, ownerPath, trim);
  for (const v of input.volumes) {
    if ('trim_tile' in v && v.trim_tile !== undefined)
      assertCatalogTile(state.catalog.surfaces, ownerPath, v.trim_tile);
  }
};

const sampleTileAt = (
  state: EvalState,
  x: number,
  y: number,
  z: number,
  face: 'top' | 'side' | 'bottom',
): string | undefined => {
  const v = voxelAt(state, x, y, z);
  if (v <= 0) return undefined;
  const desc = describeBlockState(state.states[v]!);
  if (!desc.solidOpaque) return undefined;
  return desc[face];
};

const sampleRoomPalette = (state: EvalState, room: StructureRoomMeta): InteriorRoomPalette => {
  const midX = Math.floor((room.from[0] + room.to[0]) * 0.5);
  const midZ = Math.floor((room.from[2] + room.to[2]) * 0.5);
  const wallY = Math.min(room.to[1] - 1, room.from[1] + 2);
  const floor =
    sampleTileAt(state, midX, room.from[1], midZ, 'top') ??
    sampleTileAt(state, room.from[0] + 1, room.from[1], room.from[2] + 1, 'top');
  const wall =
    sampleTileAt(state, midX, wallY, room.from[2], 'side') ??
    sampleTileAt(state, room.from[0], wallY, midZ, 'side');
  const trim = sampleTileAt(state, room.from[0], wallY, room.from[2], 'side');
  const plinth = sampleTileAt(state, room.from[0], room.from[1] + 1, room.from[2], 'side');
  const ceiling = sampleTileAt(state, midX, room.to[1], midZ, 'bottom');
  return {
    ...(floor ? { floor } : {}),
    ...(wall ? { wall } : {}),
    ...(trim ? { trim } : {}),
    ...(plinth ? { plinth } : {}),
    ...(ceiling ? { ceiling } : {}),
  };
};

/** Room lowered and reconciled into the shared voxel grid, ready for occupancy and layout. */
interface PreparedInteriorRoom {
  readonly ownerPath: string;
  readonly room: StructureRoomMeta;
  readonly ctx: ReturnType<typeof lowerInteriorAstToInput>;
  readonly roomOpenings: readonly StructureOpeningMeta[];
  readonly volumes: ReturnType<typeof buildSculptedVolumes>;
}

const prepareInteriorRoom = (
  state: EvalState,
  ownerPath: string,
  op: FramedInteriorRoomOp,
  room: StructureRoomMeta,
  roomOpenings: readonly StructureOpeningMeta[],
  rooms: readonly StructureRoomMeta[],
  roomStairs: readonly InteriorStairSpan[],
): PreparedInteriorRoom => {
  const roomPalette = sampleRoomPalette(state, room);
  const ctx = lowerInteriorAstToInput(op, room, roomOpenings, state.seed, roomStairs, roomPalette);
  assertAuthoredTiles(state, ownerPath, ctx.roomInput);
  const thickWalls = resolveAlcoveThickWalls(state, ctx.roomInput, roomOpenings);
  const volumes = buildSculptedVolumes(ctx.roomInput, thickWalls);
  reconcileRoomVoxels(state, ownerPath, volumes, roomOpenings, room, rooms, ctx.roomInput);
  return { ownerPath, room, ctx, roomOpenings, volumes };
};

const disambiguateRoomLights = (
  compiled: Omit<CompiledInteriorRoom, 'audit'>,
  occ: number,
): Omit<CompiledInteriorRoom, 'audit'> => {
  if (occ === 0) return compiled;
  const oldPrefix = `${compiled.room_id}:`;
  const newPrefix = `${compiled.room_id}_${occ}:`;
  return {
    ...compiled,
    playable_meta: {
      ...compiled.playable_meta,
      hooks: compiled.playable_meta.hooks.map((h) =>
        h.kind === 'toggle_light' && h.light_id.startsWith(oldPrefix)
          ? {
              ...h,
              light_id: `${newPrefix}${h.light_id.slice(oldPrefix.length)}`,
            }
          : h,
      ),
    },
  };
};

const finalizeInteriorRoom = (
  state: EvalState,
  prepared: PreparedInteriorRoom,
  physics: GridOccupancyQuery,
  occ: number,
): CompiledInteriorRoom => {
  const { ownerPath, room, ctx, roomOpenings, volumes } = prepared;
  const glazed = resolveRoomGlazing(state, ctx.roomInput, roomOpenings);
  const roomInput = glazed.props?.some((prop) => prop.asset_alias)
    ? { ...glazed, props: glazed.props.map((prop) => bindPlacement(state, ownerPath, prop)) }
    : glazed;
  const { room_id, style_dna } = roomInput;
  const structure = resolveStructuralOccupancy(roomInput, volumes.boxes, {
    physics,
    shape: room.shape,
  });
  const shell = buildInteriorShell(roomInput, structure, collectCorbelCandidates(room));
  const solved = solveInteriorLayout(roomInput, structure, shell.boxes, ownerPath);
  const ir: InteriorSubVoxelIR = {
    room_id,
    units_per_block: SUBVOXEL_UNITS_PER_BLOCK,
    boxes: solved.boxes,
    clear_path_cells: solved.circulation.clear_path_cells,
    corbel_blocked_cells: shell.corbel_blocked_cells,
  };
  for (const box of ir.boxes) assertCatalogTile(state.catalog.surfaces, ownerPath, box.tile_id);
  const sunShafts =
    ctx.sunShaftConfig.enabled === false
      ? []
      : generateInteriorSunShafts(roomInput, ctx.sunShaftConfig);
  const nbtLowering = lowerInteriorToVanillaNbt(state.catalog.blocks, solved.resolved_room, ir);
  const playableMeta = emitPlayableInteriorMeta(
    solved.resolved_room,
    ir,
    solved.hooks,
    room.acousticSpace,
  );
  const compiled = disambiguateRoomLights(
    {
      room_id,
      input: roomInput,
      ir,
      contact_ao_strength: resolveContactAoStrength(style_dna.mood, ctx.contactAoStrength),
      sun_shafts: sunShafts,
      window_panes: solved.window_panes,
      nbt_lowering: nbtLowering,
      playable_meta: playableMeta,
      custom_mounts: solved.custom_mounts,
    },
    occ,
  );
  const audit = evaluateInteriorAudit({
    room: solved.resolved_room,
    ir,
    circulation: solved.circulation,
    solids: structure.solidAt,
    sunShafts,
    playableMeta,
    nbt: nbtLowering,
  });
  return { ...compiled, audit };
};

/** Compiles all declared ashfox 1 interior ops against evaluated rooms & openings. */
export const compileEvaluatedInteriors = (
  state: EvalState,
  specs: readonly {
    readonly ownerPath: string;
    readonly op: InteriorRoomOp;
    readonly frame?: FrameTransform;
  }[],
  rooms: readonly StructureRoomMeta[],
  openings: readonly StructureOpeningMeta[],
  stairs: readonly StructureStairMeta[] = [],
): readonly CompiledInteriorRoom[] => {
  const fixturesByRoom = indexRoomFixtures(rooms, openings, stairs);
  const prepared: PreparedInteriorRoom[] = [];
  for (const { ownerPath, op, frame } of specs) {
    const fixtures = fixturesByRoom.get(op.room);
    if (!fixtures) {
      throw new Error(`Unknown interior target room "${op.room}" in ${ownerPath}`);
    }
    const { room } = fixtures;
    const transformedOp = transformInteriorOpByFrame(op, frame ?? IDENTITY_FRAME, room);
    prepared.push(
      prepareInteriorRoom(
        state,
        ownerPath,
        transformedOp,
        room,
        fixtures.openings,
        rooms,
        fixtures.stairs,
      ),
    );
  }
  const physics = gridOccupancyQuery(state);
  const roomCounts = new Map<string, number>();
  return prepared.map((item) => {
    const occ = roomCounts.get(item.ctx.roomInput.room_id) ?? 0;
    roomCounts.set(item.ctx.roomInput.room_id, occ + 1);
    return finalizeInteriorRoom(state, item, physics, occ);
  });
};

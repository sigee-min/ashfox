import { failEval, voxelAt } from '../spatial';
import { buildSculptedVolumes } from './partition';
import { placementResolver } from './placementAssets';
import { resolveContactAoStrength } from './contactAo';
import { lowerInteriorRoomOp, type LoweredInteriorContext } from './lowerAst';
import { lowerInteriorToVanillaNbt } from './nbtLower';
import { emitPlayableInteriorMeta } from './hooksBridge';
import { IDENTITY_FRAME, type FrameTransform } from '../ops/transform';
import { type IntVec3 } from '../../../project/structure/contract';
import type { InteriorRoomOp } from '../../../project/structure/interiorDef';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type CompiledInteriorRoom,
  type InteriorRoomInput,
  type InteriorRoomPalette,
  type InteriorSubVoxelIR,
  type StructureOpeningMeta,
  type StructureRoomMeta,
  type StructureStairMeta,
} from '../contract';
import { evaluateInteriorAudit } from './audit';
import { resolveStructuralOccupancy } from './occupancy';
import { solveInteriorLayout } from './solver';
import { generateInteriorSunShafts, resolveRoomGlazing } from './glazing';
import { buildInteriorShell } from './shell';
import { cutRoomGrid, resolveAlcoveThickWalls, roomGrid, type RoomGrid } from './roomGrid';
import { gridOccupancyQuery, type GridOccupancyQuery } from '../meta/physics';
import type { EvalState } from '../ops/evalState';
import { assertCatalogTile, describeBlockState, packCellKey } from '../tiles';

const indexRoomFixtures = (
  rooms: readonly StructureRoomMeta[],
  openings: readonly StructureOpeningMeta[],
  stairs: readonly StructureStairMeta[],
) => {
  const openingsByRoom = new Map<string, StructureOpeningMeta[]>();
  for (const opening of openings) {
    const owned = openingsByRoom.get(opening.room);
    if (owned) owned.push(opening);
    else openingsByRoom.set(opening.room, [opening]);
  }
  const entries = stairs.map((stair) => {
    const cells = [...stair.stepCells, ...stair.entryCells, ...stair.exitCells];
    const min: [number, number, number] = [Infinity, Infinity, Infinity];
    const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
    for (const cell of cells) {
      for (const axis of [0, 1, 2] as const) {
        min[axis] = Math.min(min[axis], cell[axis]);
        max[axis] = Math.max(max[axis], cell[axis]);
      }
    }
    return { cells, min, max, stair };
  });
  return new Map(
    rooms.map((room) => [
      room.name,
      {
        room,
        openings: openingsByRoom.get(room.name) ?? [],
        stairs: entries
          .filter(
            ({ cells, min, max }) =>
              max[0] > room.from[0] &&
              min[0] < room.to[0] &&
              max[2] > room.from[2] &&
              min[2] < room.to[2] &&
              max[1] >= room.from[1] &&
              min[1] <= room.to[1] &&
              cells.some(
                ([x, y, z]) =>
                  x > room.from[0] &&
                  x < room.to[0] &&
                  y >= room.from[1] &&
                  y <= room.to[1] &&
                  z > room.from[2] &&
                  z < room.to[2],
              ),
          )
          .map((e) => e.stair),
      },
    ]),
  );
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

const finishTile = (
  state: EvalState,
  owner: string,
  tag: string | undefined,
  sampled: string | undefined,
) => {
  if (!tag) return sampled;
  let best: string | undefined;
  for (const { value } of state.catalog.surfaces) {
    if (
      !value.finish ||
      ![value.finish, value.relief_pattern, value.material].some((value) => value === tag)
    )
      continue;
    for (const tile of value.tiles) {
      if (tile === sampled) return tile;
      if (!best || tile < best) best = tile;
    }
  }
  return best ?? failEval(owner, 'structure.unknown-finish', 'No surface matches ' + tag);
};

const sampleRoomPalette = (
  state: EvalState,
  room: StructureRoomMeta,
  owner: string,
): InteriorRoomPalette => {
  const midX = Math.floor((room.from[0] + room.to[0]) * 0.5);
  const midZ = Math.floor((room.from[2] + room.to[2]) * 0.5);
  const wallY = Math.min(room.to[1] - 1, room.from[1] + 2);
  const floor = finishTile(
    state,
    owner,
    room.program?.finish?.floor,
    sampleTileAt(state, midX, room.from[1], midZ, 'top') ??
      sampleTileAt(state, room.from[0] + 1, room.from[1], room.from[2] + 1, 'top'),
  );
  const wall = finishTile(
    state,
    owner,
    room.program?.finish?.wall,
    sampleTileAt(state, midX, wallY, room.from[2], 'side') ??
      sampleTileAt(state, room.from[0], wallY, midZ, 'side'),
  );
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

/** Room lowered and cut into the shared voxel grid, ready for occupancy and layout. */
interface PreparedInteriorRoom {
  readonly removed: ReadonlyMap<number, number>;
  readonly resolve: ReturnType<typeof placementResolver>['resolve'];
  readonly ownerPath: string;
  readonly room: StructureRoomMeta;
  readonly ctx: LoweredInteriorContext;
  readonly volumes: ReturnType<typeof buildSculptedVolumes>;
}

const finalizeInteriorRoom = (
  state: EvalState,
  prepared: PreparedInteriorRoom,
  physics: GridOccupancyQuery & RoomGrid,
  occ: number,
): CompiledInteriorRoom => {
  const { ownerPath, room, ctx, volumes } = prepared;
  resolveRoomGlazing(state, ctx.roomInput);
  const roomInput =
    ctx.roomInput.props?.length || room.program
      ? { ...ctx.roomInput, props: prepared.resolve(ctx.roomInput) }
      : ctx.roomInput;
  const { room_id, style_dna } = roomInput;
  const structure = resolveStructuralOccupancy(roomInput, volumes.boxes, physics, room.shape);
  const corbelCandidates: IntVec3[] = [];
  if (room.from[1] > 0) {
    const cy = room.from[1] - 1;
    for (let x = room.from[0]; x <= room.to[0]; x += 1) {
      corbelCandidates.push([x, cy, room.from[2]], [x, cy, room.to[2]]);
    }
    for (let z = room.from[2] + 1; z < room.to[2]; z += 1) {
      corbelCandidates.push([room.from[0], cy, z], [room.to[0], cy, z]);
    }
  }
  const shell = buildInteriorShell(state.catalog, roomInput, structure, corbelCandidates, physics);
  const solved = solveInteriorLayout(state.catalog, roomInput, structure, shell.boxes, ownerPath);
  const [sw, , sd] = state.size;
  for (const position of solved.hangingLights) {
    const [x, y, z] = position.map(Math.floor) as [number, number, number];
    const ceiling = (structure.bounds.ceilY * sd + z) * sw + x;
    const light = (y * sd + z) * sw + x;
    const trussState = structure.ceilingSupports.has(packCellKey(x, z))
      ? prepared.removed.get(ceiling)
      : undefined;
    state.nbtSuspensions.push({ light, ceiling, ...(trussState ? { trussState } : {}) });
  }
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
      : generateInteriorSunShafts(state.catalog, roomInput, ctx.sunShaftConfig);
  const nbtLowering = lowerInteriorToVanillaNbt(
    state.catalog,
    solved.resolved_room,
    ir,
    solved.hangingLights,
  );
  const playableMeta = emitPlayableInteriorMeta(
    state.catalog,
    solved.resolved_room,
    ir,
    solved.hooks,
    room.acousticSpace,
  );
  const oldPrefix = `${room_id}:`;
  const newPrefix = `${room_id}_${occ}:`;
  const finalPlayableMeta =
    occ === 0
      ? playableMeta
      : {
          ...playableMeta,
          hooks: playableMeta.hooks.map((h) =>
            h.kind === 'toggle_light' && h.light_id.startsWith(oldPrefix)
              ? { ...h, light_id: `${newPrefix}${h.light_id.slice(oldPrefix.length)}` }
              : h,
          ),
        };
  const audit = evaluateInteriorAudit({
    mounts: solved.custom_mounts,
    room: solved.resolved_room,
    ir,
    circulation: solved.circulation,
    solids: structure.solidAt,
    sunShafts,
    playableMeta,
    nbt: nbtLowering,
  });
  return {
    room_id,
    input: roomInput,
    ir,
    contact_ao_strength: resolveContactAoStrength(
      state.catalog,
      style_dna.mood,
      ctx.contactAoStrength,
    ),
    sun_shafts: sunShafts,
    window_panes: solved.window_panes,
    nbt_lowering: nbtLowering,
    playable_meta: finalPlayableMeta,
    custom_mounts: solved.custom_mounts,
    ...(solved.anchors.length ? { anchors: solved.anchors } : {}),
    audit,
  };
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
  // Every room is read first and cut once; placement and finishes read the cut grid.
  const lowered = specs.map(({ ownerPath, op, frame = IDENTITY_FRAME }) => {
    const fixtures = fixturesByRoom.get(op.room);
    if (!fixtures) throw new Error(`Unknown interior target room "${op.room}" in ${ownerPath}`);
    const { room, openings: roomOpenings, stairs: roomStairs } = fixtures;
    const { measure, resolve } = placementResolver(state, ownerPath, room, frame);
    const palette = sampleRoomPalette(state, room, ownerPath);
    const ctx = lowerInteriorRoomOp(
      state.catalog,
      op,
      frame,
      room,
      roomOpenings,
      state.seed,
      measure,
      roomStairs,
      palette,
    );
    assertAuthoredTiles(state, ownerPath, ctx.roomInput);
    const thickWalls = resolveAlcoveThickWalls(state, ctx.roomInput, roomOpenings);
    const volumes = buildSculptedVolumes(state.catalog, ctx.roomInput, thickWalls);
    return { ownerPath, room, ctx, volumes, resolve, openings: roomOpenings };
  });
  const prepared = lowered.map((item) => ({
    ...item,
    removed: cutRoomGrid(state, { ...item, input: item.ctx.roomInput }, rooms),
  }));
  const physics = { ...gridOccupancyQuery(state), ...roomGrid(state) };
  const roomCounts = new Map<string, number>();
  return prepared.map((item) => {
    const occ = roomCounts.get(item.ctx.roomInput.room_id) ?? 0;
    roomCounts.set(item.ctx.roomInput.room_id, occ + 1);
    return finalizeInteriorRoom(state, item, physics, occ);
  });
};

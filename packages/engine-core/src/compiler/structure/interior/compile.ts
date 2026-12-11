import type { CardinalFacing, IntVec3 } from '../../../project/structure/contract';
import type { InteriorRoomOp } from '../../../project/structure/interiorDef';
import { parseBlockState } from '../../../project/structure/state';
import {
  qualifyCustomAssetKey,
  type StructureOpeningMeta,
  type StructureRoomMeta,
  type StructureStairMeta,
} from '../contract';
import { voxelAt } from '../gridQuery';
import { gridCellSolids } from '../meta/blockPhysics';
import { putVoxel, resolvePaletteEntry } from '../ops/jigsaw';
import { assertCatalogTile } from '../tiles/blockCheck';
import { describeBlockState } from '../tiles/blocks';
import type { EvalState, FrameTransform } from '../weather/weathering';
import { evaluateInteriorAudit, type InteriorAuditInput } from './audit';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type AlcoveVolumeSpec,
  type InteriorRoomInput,
  type InteriorRoomPalette,
  type InteriorStairSpan,
  type InteriorSubVoxelIR,
} from './contract';
import type { CompiledInteriorRoom, CustomPropMount } from './types';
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
import { buildSculptedVolumes } from './volume';
import type { AlcoveCarveSpec } from './volumeOps';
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

const FRAGILE_EXTERIOR_SUBSTRS = [
  '_slab',
  '_trapdoor',
  'lantern',
  'torch',
  '_stairs',
  '_fence',
  '_wall',
  'glass_pane',
  'iron_bars',
  '_sign',
  '_banner',
  '_button',
  'chain',
  'flower_pot',
  'vine',
  '_door',
];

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
  const name = state.states[v] ?? '';
  return FRAGILE_EXTERIOR_SUBSTRS.some((s) => name.includes(s));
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
  const curState = state.states[cur] ?? '';
  const curShape = describeBlockState(curState).shape;
  if (curShape === 'door' || curShape === 'pane') return false;
  const [ix, iz] = WALL_INWARD[carve.wall];
  const backing = voxelAt(state, x - ix, y, z - iz);
  if (backing <= 0 || isFragileOutwardBlock(state, x - ix, y, z - iz)) return false;
  if (!describeBlockState(state.states[backing] ?? '').solidOpaque) return false;
  return voxelAt(state, x + ix, y, z + iz) <= 0;
};

const isAlcoveRowBacked = (
  state: EvalState,
  spec: AlcoveVolumeSpec,
  openings: readonly StructureOpeningMeta[],
  ax: boolean,
  wallB: number,
  u: number,
  y0: number,
  y1: number,
  depth: number,
): number => {
  let count = 0;
  for (let y = y0; y <= y1; y += 1) {
    const pos: IntVec3 = ax ? [u, y, wallB] : [wallB, y, u];
    if (!canCarveAlcoveCell(state, { pos, wall: spec.wall, depth_16: depth }, openings)) return -1;
    count += 1;
  }
  return count;
};

const isAlcoveThickWall = (
  state: EvalState,
  room: InteriorRoomInput,
  spec: AlcoveVolumeSpec,
  openings: readonly StructureOpeningMeta[],
): boolean => {
  const depth = spec.depth_16 === 0 ? 0 : Math.min(12, Math.max(4, spec.depth_16 ?? 8));
  if (depth <= 0) return false;
  const ax = spec.wall === 'north' || spec.wall === 'south';
  const [bf, bt] = [room.bounds_from, room.bounds_to];
  const wallB = { north: bf[2], south: bt[2], west: bf[0], east: bt[0] }[spec.wall];
  const u0 = Math.max((ax ? bf[0] : bf[2]) + 1, (ax ? bf[0] : bf[2]) + 1 + spec.at_u);
  const u1 = Math.min((ax ? bt[0] : bt[2]) - 1, (ax ? bf[0] : bf[2]) + spec.at_u + spec.width_b);
  const y0 = Math.max(
    bf[1] + 1,
    bf[1] + 1 + Math.floor((spec.y_offset_16 ?? 0) / SUBVOXEL_UNITS_PER_BLOCK),
  );
  const y1 = Math.min(bt[1] - 1, y0 + spec.height_b - 1);
  if (u1 < u0 || y1 < y0) return false;
  let cells = 0;
  for (let u = u0; u <= u1; u += 1) {
    const n = isAlcoveRowBacked(state, spec, openings, ax, wallB, u, y0, y1, depth);
    if (n < 0) return false;
    cells += n;
  }
  return cells > 0;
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
      putVoxel(state, ownerPath, c.pos, 'minecraft:air', null, true);
  }
  for (const p of doorways) {
    putVoxel(state, ownerPath, p, 'minecraft:air', null, true);
    putVoxel(state, ownerPath, [p[0], p[1] + 1, p[2]], 'minecraft:air', null, true);
  }
  const [w, h, d] = state.size;
  for (const [x, y, z] of sunkenCells) {
    if (x >= 0 && x < w && y >= 0 && y < h && z >= 0 && z < d) {
      putVoxel(state, ownerPath, [x, y, z], 'minecraft:oak_slab[type=bottom]', null, true);
    }
  }
};

const resolveMountAliases = (
  state: EvalState,
  ownerPath: string,
  mounts: readonly CustomPropMount[],
): readonly CustomPropMount[] =>
  mounts.map((m) => {
    const res = resolvePaletteEntry(state, m.asset_alias, ownerPath, [0, 0, 0]);
    const qualified = res.assetAlias
      ? res.assetAlias
      : qualifyCustomAssetKey(ownerPath, m.asset_alias);
    return { ...m, asset_alias: qualified };
  });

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
  const blockState = state.states[v] ?? '';
  const { shape } = describeBlockState(blockState);
  return (
    parseBlockState(blockState).properties.hanging === 'true' ||
    shape === 'chain' ||
    shape === 'lantern'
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
    putVoxel(state, ownerPath, [x, y, z], 'minecraft:air', null, true);
    return;
  }
  for (let cy = y; cy < yRoof; cy += 1) {
    putVoxel(state, ownerPath, [x, cy, z], 'minecraft:chain', null, true);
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
const assertAuthoredTiles = (ownerPath: string, input: InteriorRoomInput): void => {
  const trim = input.architecture.trim_tile;
  if (trim !== undefined) assertCatalogTile(ownerPath, trim);
  for (const v of input.volumes) {
    if ('trim_tile' in v && v.trim_tile !== undefined) assertCatalogTile(ownerPath, v.trim_tile);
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
  const desc = describeBlockState(state.states[v] ?? '');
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

/** A compiled room whose audit waits until every room has carved the shared voxel grid. */
interface InteriorRoomDraft {
  readonly compiled: Omit<CompiledInteriorRoom, 'audit'>;
  readonly auditInput: Omit<InteriorAuditInput, 'solids'>;
}

const compileSingleInterior = (
  state: EvalState,
  ownerPath: string,
  op: InteriorRoomOp,
  room: StructureRoomMeta,
  roomOpenings: readonly StructureOpeningMeta[],
  rooms: readonly StructureRoomMeta[],
  roomStairs: readonly InteriorStairSpan[],
): InteriorRoomDraft => {
  const roomPalette = sampleRoomPalette(state, room);
  const ctx = lowerInteriorAstToInput(op, room, roomOpenings, state.seed, roomStairs, roomPalette);
  assertAuthoredTiles(ownerPath, ctx.roomInput);
  const thickWalls = resolveAlcoveThickWalls(state, ctx.roomInput, roomOpenings);
  const volumes = buildSculptedVolumes(ctx.roomInput, thickWalls);
  reconcileRoomVoxels(state, ownerPath, volumes, roomOpenings, room, rooms, ctx.roomInput);
  const structure = resolveStructuralOccupancy(ctx.roomInput, volumes.boxes);
  const shell = buildInteriorShell(ctx.roomInput, structure, collectCorbelCandidates(room));
  const solved = solveInteriorLayout(ctx.roomInput, structure, shell.boxes);
  const ir: InteriorSubVoxelIR = {
    room_id: ctx.roomInput.room_id,
    units_per_block: SUBVOXEL_UNITS_PER_BLOCK,
    boxes: solved.boxes,
    clear_path_cells: solved.circulation.clear_path_cells,
    corbel_blocked_cells: shell.corbel_blocked_cells,
  };
  for (const box of ir.boxes) assertCatalogTile(ownerPath, box.tile_id);
  const sunShafts =
    ctx.sunShaftConfig.enabled === false
      ? []
      : generateInteriorSunShafts(ctx.roomInput, ctx.sunShaftConfig);
  const nbtLowering = lowerInteriorToVanillaNbt(solved.resolved_room, ir);
  const playableMeta = emitPlayableInteriorMeta(solved.resolved_room, ir, solved.hooks);
  const auditInput = {
    room: solved.resolved_room,
    ir,
    circulation: solved.circulation,
    sunShafts,
    playableMeta,
    nbt: nbtLowering,
  };
  const compiled = {
    room_id: ctx.roomInput.room_id,
    input: ctx.roomInput,
    ir,
    contact_ao_strength: resolveContactAoStrength(
      ctx.roomInput.style_dna.mood,
      ctx.contactAoStrength,
    ),
    sun_shafts: sunShafts,
    window_panes: solved.window_panes,
    nbt_lowering: nbtLowering,
    playable_meta: playableMeta,
    custom_mounts: resolveMountAliases(state, ownerPath, solved.custom_mounts),
  };
  return { compiled, auditInput };
};

const disambiguateRoomLights = (
  compiled: InteriorRoomDraft['compiled'],
  occ: number,
): InteriorRoomDraft['compiled'] => {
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
  const roomCounts = new Map<string, number>();
  const drafts: InteriorRoomDraft[] = [];
  for (const { ownerPath, op, frame } of specs) {
    const fixtures = fixturesByRoom.get(op.room);
    if (!fixtures) {
      throw new Error(`Unknown interior target room "${op.room}" in ${ownerPath}`);
    }
    const { room } = fixtures;
    const transformedOp = frame ? transformInteriorOpByFrame(op, frame, room) : op;
    const { compiled, auditInput } = compileSingleInterior(
      state,
      ownerPath,
      transformedOp,
      room,
      fixtures.openings,
      rooms,
      fixtures.stairs,
    );
    const occ = roomCounts.get(compiled.room_id) ?? 0;
    roomCounts.set(compiled.room_id, occ + 1);
    drafts.push({ compiled: disambiguateRoomLights(compiled, occ), auditInput });
  }
  const solids = gridCellSolids(state);
  return drafts.map(({ compiled, auditInput }) => ({
    ...compiled,
    audit: evaluateInteriorAudit({ ...auditInput, solids }),
  }));
};

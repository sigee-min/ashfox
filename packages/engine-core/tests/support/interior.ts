import type {
  InteriorRoomInput,
  SubVoxelBoxIR,
} from '../../src/compiler/structure/interior/contract';
import { resolveStructuralOccupancy } from '../../src/compiler/structure/interior/occupancy';
import { buildInteriorShell } from '../../src/compiler/structure/interior/shell';
import { solveInteriorLayout } from '../../src/compiler/structure/interior/solver';
import {
  buildCirculationSnapshot,
  validateClearPath,
} from '../../src/compiler/structure/interior/solverPath';
import { buildSculptedVolumes } from '../../src/compiler/structure/interior/volume';

/** Structural occupancy of a hand-written room, with its volumes sculpted as in production. */
export const structureOf = (room: InteriorRoomInput) =>
  resolveStructuralOccupancy(room, buildSculptedVolumes(room).boxes);

export const shellOf = (
  room: InteriorRoomInput,
  corbels: Parameters<typeof buildInteriorShell>[2] = [],
) => buildInteriorShell(room, structureOf(room), corbels);

/** Solves a hand-written room; `shellBoxes` defaults to an undecorated room. */
export const solveRoom = (room: InteriorRoomInput, shellBoxes: readonly SubVoxelBoxIR[] = []) =>
  solveInteriorLayout(room, structureOf(room), shellBoxes);

/** Circulation snapshot of exactly `boxes`, without running the layout solver. */
export const snapshotOf = (room: InteriorRoomInput, boxes: readonly SubVoxelBoxIR[]) =>
  buildCirculationSnapshot(room, resolveStructuralOccupancy(room, []), boxes);

export const clearPathOf = (
  room: InteriorRoomInput,
  boxes: readonly SubVoxelBoxIR[],
  hooks: Parameters<typeof validateClearPath>[3] = [],
) => validateClearPath(room, snapshotOf(room, boxes), boxes, hooks);

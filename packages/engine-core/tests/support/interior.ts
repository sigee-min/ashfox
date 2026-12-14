import { cell } from './blocks';
import type {
  InteriorRoomInput,
  SubVoxelBoxIR,
} from '../../src/compiler/structure/interior/contract';
import { resolveStructuralOccupancy } from '../../src/compiler/structure/interior/occupancy';
import { buildInteriorShell } from '../../src/compiler/structure/interior/shell';
import { solveInteriorLayout } from '../../src/compiler/structure/interior/solver';
import { buildCirculationSnapshot } from '../../src/compiler/structure/interior/solverPath';
import { buildSculptedVolumes } from '../../src/compiler/structure/interior/volume';
import { gridOccupancyQuery } from '../../src/compiler/structure/meta/blockPhysics';

/** Test room physics is built from its shell and declared floor recesses. */
export const testStructure = (room: InteriorRoomInput, boxes: readonly SubVoxelBoxIR[]) =>
  resolveStructuralOccupancy(room, boxes, { physics: physicsOf(room) });

/** Structural occupancy of a hand-written room, with its volumes sculpted as in production. */
export const structureOf = (room: InteriorRoomInput) =>
  testStructure(room, buildSculptedVolumes(room).boxes);

export const shellOf = (
  room: InteriorRoomInput,
  corbels: Parameters<typeof buildInteriorShell>[2] = [],
): ReturnType<typeof buildInteriorShell> => buildInteriorShell(room, structureOf(room), corbels);

/** Solves a hand-written room; `shellBoxes` defaults to an undecorated room. */
export const solveRoom = (
  room: InteriorRoomInput,
  shellBoxes: readonly SubVoxelBoxIR[] = [],
): ReturnType<typeof solveInteriorLayout> =>
  solveInteriorLayout(room, structureOf(room), shellBoxes);

/** Circulation snapshot of exactly `boxes`, without running the layout solver. */
export const snapshotOf = (room: InteriorRoomInput, boxes: readonly SubVoxelBoxIR[]) =>
  buildCirculationSnapshot(room, testStructure(room, []), boxes);

/** Solid blocks of a hand-written room: plank shell, open openings and recessed pit floors. */
const physicsOf = (room: InteriorRoomInput) => {
  const [from, to] = [room.bounds_from, room.bounds_to];
  const size = [to[0] + 1, to[1] + 1, to[2] + 1] as const;
  const voxels = new Int32Array(size[0] * size[1] * size[2]);
  const fill = (a: readonly number[], b: readonly number[], state: number): void => {
    for (let y = a[1]!; y <= b[1]!; y += 1)
      for (let z = a[2]!; z <= b[2]!; z += 1)
        for (let x = a[0]!; x <= b[0]!; x += 1) voxels[(y * size[2] + z) * size[0] + x] = state;
  };
  fill(from, to, 1);
  fill(
    from.map((v) => v + 1),
    to.map((v) => v - 1),
    0,
  );
  for (const o of room.openings) fill(o.from, o.to, 0);
  for (const cell of buildSculptedVolumes(room).sunken_cells) fill(cell, cell, 2);
  const states = ['minecraft:air', 'minecraft:oak_planks', 'minecraft:oak_slab[type=bottom]'];
  return gridOccupancyQuery({ size, voxels, states: states.map(cell) });
};

export const solidsOf = (room: InteriorRoomInput) => physicsOf(room).solidAt;

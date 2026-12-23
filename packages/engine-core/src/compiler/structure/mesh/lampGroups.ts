/**
 * Where the block light of a structure comes from, and which of it is switched with a room.
 *
 * Owner: structure/mesh. Guarantees: the models and the ground of a world read the same sources; a
 * source in a declared room that is enclosed belongs to the group of that room, and every other
 * one stays outdoor light. A group is named by its room, and `ids` gives the groups their slots.
 */
import { emissionEmitsPointLight, hexToLinearRgb } from '../../../project/program/syntax/emission';
import { WORLD_LAMP_SLOTS } from '../../../../../library/sdk/spec/worldManifest';
import { SUBVOXEL_UNITS_PER_BLOCK, type PlayableLight, type StructureGrid } from '../contract';
import { structureFrameOffset } from '../spatial';
import { describeBlockState } from '../tiles';

type Cell = readonly [number, number, number];

export interface LampSource {
  /** Grid cell of the source, which may lie outside the grid. */
  readonly cell: Cell;
  /** Index into `ids`; absent for outdoor light. */
  readonly group?: number;
}

export interface LampSources {
  readonly ids: readonly string[];
  readonly sources: readonly LampSource[];
}

/** The cells of the lights, the lit interior boxes and the emissive blocks of a grid. */
const sourceCells = (grid: StructureGrid, lights: readonly PlayableLight[]): Cell[] => {
  const origin = structureFrameOffset(grid);
  const cells: Cell[] = [];
  for (const { position, color, intensity, radius } of lights) {
    if (!emissionEmitsPointLight({ intensity, color: hexToLinearRgb(color), radius })) continue;
    const [x, y, z] = position.map((at, axis) => Math.floor(at - origin[axis]!));
    cells.push([x!, y!, z!]);
  }
  for (const room of grid.interiors ?? []) {
    for (const box of room.ir.boxes) {
      if (!box.lightSource) continue;
      const [x, y, z] = box.from_16.map((lo, axis) =>
        Math.floor((lo + box.to_16[axis]!) / (2 * SUBVOXEL_UNITS_PER_BLOCK)),
      );
      cells.push([x!, y!, z!]);
    }
  }
  const descs = grid.states.map(describeBlockState);
  const [w, , d] = grid.size;
  for (let i = 0; i < grid.voxels.length; i += 1) {
    const state = grid.voxels[i]!;
    if (state <= 0 || grid.customTags[i] !== null) continue;
    const { emissive, layer } = descs[state]!;
    if (emissionEmitsPointLight(emissive) || (layer === 'emissive' && emissive === null)) {
      cells.push([i % w, Math.floor(i / (w * d)), Math.floor(i / w) % d]);
    }
  }
  return cells;
};

/** The room of a cell: the smallest declared one that holds its middle, if that one is enclosed. */
export const indexLampRooms = (grid: StructureGrid) => {
  const volume = ({ from, to }: StructureGrid['rooms'][number]) =>
    (to[0] - from[0] + 1) * (to[1] - from[1] + 1) * (to[2] - from[2] + 1);
  const rooms = [...grid.rooms].sort((a, b) => volume(a) - volume(b));
  return (cell: Cell): StructureGrid['rooms'][number] | undefined => {
    const room = rooms.find(({ from, to }) =>
      cell.every((at, axis) => at >= from[axis]! && at <= to[axis]!),
    );
    return room?.enclosed ? room : undefined;
  };
};

export const lampSources = (grid: StructureGrid, lights: readonly PlayableLight[]): LampSources => {
  const roomOf = indexLampRooms(grid);
  const cells = sourceCells(grid, lights).map((cell) => ({ cell, room: roomOf(cell)?.name }));
  const ids = [...new Set(cells.flatMap(({ room }) => (room === undefined ? [] : [room])))].sort();
  if (ids.length > WORLD_LAMP_SLOTS) {
    throw new Error(`${ids.length} rooms hold lamps, and a file names ${WORLD_LAMP_SLOTS}`);
  }
  const sources = cells.map(({ cell, room }) =>
    room === undefined ? { cell } : { cell, group: ids.indexOf(room) },
  );
  return { ids, sources };
};

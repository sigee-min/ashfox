import { readCell } from '../../structure/bricks';
/**
 * Where a thing of a wall rule hangs: down the face of a drop, or against a wall of a house. The
 * thing stands in the cell outside the face and looks back at it. Of a house, a thing that grows
 * from the foot is mounted on any wall; one that grows from the top drapes only the faces the
 * structure lists for vines. Either keeps clear of the doors and windows beside it.
 */
import type { CardinalDir } from '../access';
import type { Cell2 } from '../frontage';
import type { Reservations } from './reserve';
import { turnedCell, worldCell } from './shape';
import type { Slot } from './slots';
import { cellKey } from './surfaceMix';
import type { House, PlacedStructure } from './types';

/** How far a wall may stand back from the edge of its footprint, behind eaves and porches. */
const SET_BACK = 3;
const FACES = { north: [0, -1], east: [1, 0], south: [0, 1], west: [-1, 0] } as const;

/** The ticks of a face that a thing may hang on. */
export interface Face {
  readonly cell: (tick: number) => import('../support').SupportCell;
  readonly low: number;
  readonly high: number;
}

interface Column {
  readonly structure: PlacedStructure;
  readonly house: House;
  readonly x: number;
  readonly z: number;
}

export interface Walls {
  /** The columns a thing at this slot may hang on: the slot on a drop, else behind it. */
  anchors(slot: Slot, onHouse: boolean): readonly Slot[];
  /**
   * The face behind the object cell, towards `away`: the drop under the way there, or the house
   * wall there with `clear` cells free of openings along it. Null where nothing takes a thing.
   */
  face(cell: Cell2, away: CardinalDir, onHouse: boolean, top: boolean, clear: number): Face | null;
}

const columnsOf = (
  structures: readonly PlacedStructure[],
  houses: ReadonlyMap<string, House>,
): ReadonlyMap<string, Column> => {
  const columns = new Map<string, Column>();
  for (const structure of structures) {
    // Wall-foot lines belong to street lots. A stacked fixed site cannot take their anchors.
    if (!structure.frontPathId) continue;
    const house = houses.get(structure.packId)!;
    const [sizeX, , sizeZ] = house.grid.size;
    for (let z = 0; z < sizeZ; z += 1) {
      for (let x = 0; x < sizeX; x += 1) {
        const at = worldCell(structure, { x, z });
        columns.set(cellKey(at.x, at.z), { structure, house, x, z });
      }
    }
  }
  return columns;
};

/** The block that stands `up` blocks over the floor of a column, or null for air. */
const blockAt = ({ house: { grid }, x, z }: Column, up: number) => {
  const [sizeX, sizeY, sizeZ] = grid.size;
  const y = up - (grid.originY ?? 0);
  const index = y < 0 || y >= sizeY ? 0 : readCell(grid.voxels, (y * sizeZ + z) * sizeX + x);
  return index > 0 ? grid.states[index]!.descriptor : null;
};

const isWall = (column: Column, up: number): boolean => {
  const block = blockAt(column, up);
  return !!block && block.shape === 'full' && !block.passable && block.boundary !== 'transmitting';
};

const isOpening = (column: Column, up: number): boolean => {
  const block = blockAt(column, up);
  return !!block && (['door', 'pane'].includes(block.shape) || block.boundary === 'transmitting');
};

/** Whether a face listed by name is the side of the placed house that looks this way. */
const listed = ({ structure, house }: Column, away: CardinalDir): boolean =>
  house.vines.some((name) => {
    const [x, z] = FACES[name as keyof typeof FACES];
    const turned = turnedCell(structure.rotation, x, z);
    const zero = turnedCell(structure.rotation, 0, 0);
    return turned.x - zero.x === away.dx && turned.z - zero.z === away.dz;
  });

/** Blocks of plain wall from the floor up, with nothing of the house in the cell before them. */
const wallBlocks = (wall: Column, own: Column | undefined): number => {
  let blocks = 0;
  while (isWall(wall, blocks) && !(own && blockAt(own, blocks))) blocks += 1;
  return blocks;
};

const houseFace = (
  columns: ReadonlyMap<string, Column>,
  { x, z }: Cell2,
  away: CardinalDir,
  { top, clear }: { readonly top: boolean; readonly clear: number },
): Face | null => {
  const { dx, dz } = away;
  const wall = columns.get(cellKey(x - dx, z - dz));
  if (!wall || (top && !listed(wall, away))) return null;
  const blocks = wallBlocks(wall, columns.get(cellKey(x, z)));
  if (blocks === 0) return null;
  for (let k = -clear; k <= clear; k += 1) {
    const side = columns.get(cellKey(x - dx - k * dz, z - dz + k * dx));
    for (let up = 0; side && up <= blocks; up += 1) if (isOpening(side, up)) return null;
  }
  const low = wall.structure.origin.y;
  return {
    low,
    high: low + 2 * blocks,
    cell: (tick) => ({
      owner: wall.structure.id,
      x: wall.x,
      z: wall.z,
      y: Math.floor((tick - wall.structure.bottomTick) / 2),
    }),
  };
};

const dropFace = (
  { index, level }: Reservations,
  { x, z }: Cell2,
  { dx, dz }: CardinalDir,
): Face | null => {
  const [own, behind] = [index(x, z), index(x - dx, z - dz)];
  if (own < 0 || behind < 0) return null;
  const [low, high] = [level[own]!, level[behind]!];
  return high > low
    ? { low, high, cell: (tick) => ({ x: x - dx, z: z - dz, y: Math.floor(tick / 2) }) }
    : null;
};

export const wallsOf = (
  reserved: Reservations,
  structures: readonly PlacedStructure[],
  houses: ReadonlyMap<string, House>,
): Walls => {
  const columns = columnsOf(structures, houses);
  return {
    anchors: (slot, onHouse) =>
      onHouse
        ? Array.from({ length: SET_BACK }, (_, k) => ({
            x: slot.x - slot.away.dx * (k + 1),
            z: slot.z - slot.away.dz * (k + 1),
            away: slot.away,
          }))
        : [slot],
    face: (cell, away, onHouse, top, clear) =>
      onHouse ? houseFace(columns, cell, away, { top, clear }) : dropFace(reserved, cell, away),
  };
};

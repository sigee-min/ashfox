import type { StructureOpeningMeta } from '../../structure/contract';
import { voxelAt } from '../../structure/gridQuery';
import { structureFrameOffset } from '../../structure/meta/frame';
import { describeBlockState } from '../../structure/tiles/blocks';
import type { WorldStructureRef } from '../contract';
import type { Xz } from './contract';

type Grid = NonNullable<WorldStructureRef['grid']>;

/** First grid layer standing on the ground; basements lie below it. */
const groundLayer = (grid: Grid): number => -(grid.originY ?? 0);

const isOpen = (grid: Grid, x: number, y: number, z: number): boolean => voxelAt(grid, x, y, z) < 1;

const isMasonry = (
  ref: WorldStructureRef,
  grid: Grid,
  x: number,
  y: number,
  z: number,
): boolean => {
  const state = voxelAt(grid, x, y, z);
  if (state < 1) return false;
  const block = ref.blockDescriptors?.[state] ?? describeBlockState(grid.states[state]!);
  return block.solidOpaque;
};

const streetDoors = (grid: Grid): readonly StructureOpeningMeta[] =>
  grid.openings.filter(
    (o) => o.kind === 'door' && o.wall === 'south' && o.from[1] === groundLayer(grid) + 1,
  );

const spanOf = (from: number, to: number): readonly number[] =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

/**
 * Where a street door's sill stands a block above the ground with nothing to climb, as cell centres
 * in the structure frame.
 */
export const missingDoorSteps = (ref: WorldStructureRef): readonly Xz[] => {
  const { grid } = ref;
  if (!grid) return [];
  const [ox, , oz] = structureFrameOffset(grid);
  const y = groundLayer(grid);
  return streetDoors(grid).flatMap((door) => {
    const z = door.to[2] + 1;
    return spanOf(door.from[0], door.to[0])
      .filter((x) => isOpen(grid, x, y, z) && isOpen(grid, x, y + 1, z))
      .map((x): Xz => [x + 0.5 + ox, z + 0.5 + oz]);
  });
};

/** Blocks above the ground a sign bracket is let into, clear of heads passing below. */
const BRACKET_LAYER = 3;

/** Depth of the wall a passer-by sees at one column: the first block back from the street. */
const streetFace = (grid: Grid, x: number, y: number): number => {
  for (let z = grid.size[2] - 1; z >= 0; z -= 1) if (!isOpen(grid, x, y, z)) return z;
  return -1;
};

/**
 * Points on the front wall face that can carry a hanging sign, nearest the street door first, in
 * the structure frame: solid behind the bracket, open where the board swings, and in plain view.
 */
export const signMounts = (ref: WorldStructureRef): readonly Xz[] => {
  const { grid } = ref;
  const door = grid && streetDoors(grid)[0];
  if (!door) return [];
  const [ox, , oz] = structureFrameOffset(grid);
  const y = groundLayer(grid) + BRACKET_LAYER;
  const doorX = (door.from[0] + door.to[0]) * 0.5;
  return spanOf(0, grid.size[0] - 1)
    .filter((x) => x < door.from[0] || x > door.to[0])
    .sort((a, b) => Math.abs(a - doorX) - Math.abs(b - doorX) || a - b)
    .flatMap((x) => {
      const z = streetFace(grid, x, y);
      const hangs = isMasonry(ref, grid, x, y, z) && streetFace(grid, x, y - 1) <= z;
      return hangs ? [[x + 0.5 + ox, z + 1 + oz] as const] : [];
    });
};
